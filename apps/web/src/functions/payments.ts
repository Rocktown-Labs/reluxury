/* oxlint-disable complexity */
import { createDb } from "@reluxury/db";
import { orderRefunds, orders } from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import { and, eq, lt } from "drizzle-orm";
import { z } from "zod";

import { auditAction } from "@/lib/audit";
import { requireDb } from "@/lib/db";
import {
  claimOrderRefund,
  completeOrderRefundClaim,
  failOrderRefundClaim,
  markOrderPaid,
  releaseExpiredOrderReservations,
  releaseOrderReservation,
} from "@/lib/payments";
import { requireStaffPermission } from "@/lib/staff-auth";
import {
  createStripeRefund,
  expireStripeCheckoutSession,
  isDefinitiveStripeRejection,
  isStripeConfigured,
  listStripeRefunds,
  retrieveStripeCheckoutSession,
  retrieveStripeRefund,
} from "@/lib/stripe";
import type { StripeRefund } from "@/lib/stripe";
import { authMiddleware } from "@/middleware/auth";

type OrderRow = typeof orders.$inferSelect;
type RefundClaimRow = typeof orderRefunds.$inferSelect;

const REFUND_RECOVERY_STALE_MS = 30_000;

async function finalizeRecoveredRefund(
  db: ReturnType<typeof requireDb>,
  order: OrderRow,
  claim: RefundClaimRow,
  refund: StripeRefund
) {
  return completeOrderRefundClaim(db, {
    claimId: claim.id,
    orderId: order.id,
    paymentIntentId: refund.payment_intent ?? order.stripePaymentIntentId,
    refundId: refund.id,
    stripeStatus: refund.status,
  });
}

/**
 * A full refund can arrive by webhook before the admin response records the
 * claim's Stripe refund id. Resolve every pending claim for an already
 * refunded order against Stripe (never by creating a new refund).
 */
async function reconcilePendingClaimsForRefundedOrder(
  db: ReturnType<typeof requireDb>,
  order: OrderRow
): Promise<void> {
  if (!order.stripePaymentIntentId) {
    return;
  }
  const pending = await db.query.orderRefunds.findMany({
    where: and(
      eq(orderRefunds.orderId, order.id),
      eq(orderRefunds.status, "pending")
    ),
  });
  if (pending.length === 0) {
    return;
  }
  let listed: StripeRefund[] | null = null;
  for (const claim of pending) {
    try {
      let refund: StripeRefund | null = null;
      if (claim.stripeRefundId) {
        refund = await retrieveStripeRefund(claim.stripeRefundId);
      } else {
        const listedRefunds = await listStripeRefunds(
          order.stripePaymentIntentId
        );
        listed = listedRefunds.data;
        refund =
          listed.find(
            (candidate) =>
              candidate.metadata?.claimId === claim.id ||
              candidate.metadata?.refundKey === claim.refundKey
          ) ?? null;
      }
      if (!refund) {
        // The order was fully refunded elsewhere and no Stripe refund carries
        // this claim's metadata: release the claim instead of blocking
        // capacity or risking a second refund.
        await db
          .update(orderRefunds)
          .set({
            lastError: "Order was already refunded outside this claim",
            status: "failed",
            stripeStatus: "failed",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(orderRefunds.id, claim.id),
              eq(orderRefunds.status, "pending")
            )
          );
        continue;
      }
      await finalizeRecoveredRefund(db, order, claim, refund);
    } catch (error) {
      console.error(
        "Failed to reconcile pending refund claim",
        claim.id,
        error
      );
    }
  }
}

/**
 * Resume pending refund claims left behind by a crash or a lost Stripe
 * response. Claims that already carry a Stripe refund id are refreshed from
 * Stripe; claims without one are matched against the PaymentIntent's existing
 * refunds before reusing the original idempotency key.
 */
async function recoverStaleOrderRefundClaims(
  db: ReturnType<typeof requireDb>,
  order: OrderRow,
  nowMs: number = Date.now()
): Promise<void> {
  if (!order.stripePaymentIntentId) {
    return;
  }
  const stale = await db.query.orderRefunds.findMany({
    where: and(
      eq(orderRefunds.orderId, order.id),
      eq(orderRefunds.status, "pending"),
      lt(orderRefunds.updatedAt, new Date(nowMs - REFUND_RECOVERY_STALE_MS))
    ),
  });
  for (const claim of stale) {
    try {
      let refund: StripeRefund | null = null;
      if (claim.stripeRefundId) {
        refund = await retrieveStripeRefund(claim.stripeRefundId);
      } else {
        const listed = await listStripeRefunds(order.stripePaymentIntentId);
        refund =
          listed.data.find(
            (candidate) =>
              candidate.metadata?.claimId === claim.id ||
              candidate.metadata?.refundKey === claim.refundKey
          ) ?? null;
      }
      if (!refund) {
        refund = await createStripeRefund({
          amountCents: claim.amountCents,
          idempotencyKey: `admin-refund:${order.id}:${claim.refundKey}`,
          metadata: { claimId: claim.id, refundKey: claim.refundKey },
          orderId: order.id,
          paymentIntentId: order.stripePaymentIntentId,
        });
      }
      await finalizeRecoveredRefund(db, order, claim, refund);
    } catch (error) {
      if (isDefinitiveStripeRejection(error)) {
        await failOrderRefundClaim(db, claim, (error as Error).message);
      }
      console.error("Failed to recover pending refund claim", claim.id, error);
    }
  }
}

function summarizeOrder(order: OrderRow) {
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    orderStatus: order.status,
    paymentFailureReason: order.paymentFailureReason,
    paymentStatus: order.paymentStatus,
    refundedAmount: order.refundedAmount,
    reservationStatus: order.reservationStatus,
    total: order.total,
  };
}

async function summarizeOrderById(
  db: ReturnType<typeof requireDb>,
  orderId: string | null,
  sessionId: string | null | undefined,
  sessionUserId: string | null
) {
  let order: OrderRow | undefined;
  if (orderId) {
    order = await db.query.orders.findFirst({
      where: eq(orders.id, orderId),
    });
  }
  if (!order && sessionId) {
    order = await db.query.orders.findFirst({
      where: eq(orders.stripeCheckoutSessionId, sessionId),
    });
  }
  if (order?.userId && order.userId !== sessionUserId) {
    throw new Error("Unauthorized");
  }
  return order ? summarizeOrder(order) : null;
}

export const syncCheckoutSession = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      orderId: z.string().min(1).optional(),
      sessionId: z.string().min(1),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const db = requireDb(createDb());
    const sessionUserId = context.session?.user.id ?? null;
    let orderId = data.orderId ?? null;
    if (!isStripeConfigured()) {
      return summarizeOrderById(db, orderId, data.sessionId, sessionUserId);
    }
    const session = await retrieveStripeCheckoutSession(data.sessionId);
    const sessionOrderId = session.metadata?.orderId ?? null;
    if (!sessionOrderId) {
      return summarizeOrderById(db, orderId, session.id, sessionUserId);
    }
    orderId = sessionOrderId;
    const existingOrder = await db.query.orders.findFirst({
      where: eq(orders.id, orderId),
    });
    if (existingOrder?.userId && existingOrder.userId !== sessionUserId) {
      throw new Error("Unauthorized");
    }
    if (
      session.payment_status === "paid" ||
      session.payment_status === "no_payment_required"
    ) {
      await markOrderPaid(db, {
        amountTotalCents: session.amount_total,
        orderId,
        paymentIntentId: session.payment_intent,
        sessionId: session.id,
      });
    } else if (session.status === "expired") {
      await releaseOrderReservation(db, orderId, {
        failureReason: "Checkout session expired",
        paymentStatus: "cancelled",
      });
    }
    return summarizeOrderById(db, orderId, session.id, sessionUserId);
  });

export const cancelCheckout = createServerFn({ method: "POST" })
  .inputValidator(z.object({ orderId: z.string().min(1) }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const db = requireDb(createDb());
    const order = await db.query.orders.findFirst({
      where: eq(orders.id, data.orderId),
    });
    if (!order) {
      return null;
    }
    const sessionUserId = context.session?.user.id ?? null;
    if (order.userId && order.userId !== sessionUserId) {
      throw new Error("Unauthorized");
    }
    if (
      order.paymentStatus === "paid" ||
      order.paymentStatus === "partially_refunded" ||
      order.paymentStatus === "refunded" ||
      order.reservationStatus !== "reserved"
    ) {
      return summarizeOrder(order);
    }

    if (order.stripeCheckoutSessionId && isStripeConfigured()) {
      let expiredConfirmed = false;
      try {
        await expireStripeCheckoutSession(order.stripeCheckoutSessionId);
        expiredConfirmed = true;
      } catch (error) {
        console.error("Stripe session expire failed", error);
        try {
          const session = await retrieveStripeCheckoutSession(
            order.stripeCheckoutSessionId
          );
          if (
            session.payment_status === "paid" ||
            session.payment_status === "no_payment_required"
          ) {
            await markOrderPaid(db, {
              amountTotalCents: session.amount_total,
              orderId: order.id,
              paymentIntentId: session.payment_intent,
              sessionId: session.id,
            });
            return summarizeOrderById(db, order.id, session.id, sessionUserId);
          }
          if (session.status === "complete") {
            // Delayed payment methods complete unpaid; keep the reservation
            // until Stripe reports async_payment_succeeded/failed.
            return summarizeOrderById(db, order.id, session.id, sessionUserId);
          }
          if (session.status === "expired") {
            expiredConfirmed = true;
          }
        } catch (retrieveError) {
          console.error("Stripe session retrieval failed", retrieveError);
        }
      }
      if (!expiredConfirmed) {
        throw new Error("Could not cancel checkout session. Please try again.");
      }
    }
    await releaseOrderReservation(db, order.id, {
      failureReason: "Customer canceled checkout",
      paymentStatus: "cancelled",
    });
    return summarizeOrderById(db, order.id, null, sessionUserId);
  });

export const getCheckoutOrderStatus = createServerFn({ method: "GET" })
  .inputValidator(z.object({ orderId: z.string().min(1) }))
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const db = requireDb(createDb());
    const order = await db.query.orders.findFirst({
      where: eq(orders.id, data.orderId),
    });
    if (!order) {
      return null;
    }
    const sessionUserId = context.session?.user.id ?? null;
    if (order.userId && order.userId !== sessionUserId) {
      throw new Error("Unauthorized");
    }
    return summarizeOrder(order);
  });

export const adminRefundOrder = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      amountCents: z.number().int().positive().optional(),
      orderId: z.string().min(1),
      refundKey: z.uuid(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    requireStaffPermission(context, "orders.manage");
    const db = requireDb(createDb());
    await releaseExpiredOrderReservations(db);
    let order = await db.query.orders.findFirst({
      where: eq(orders.id, data.orderId),
    });
    if (!order) {
      throw new Error("Order not found");
    }
    if (order.paymentStatus === "refunded") {
      await reconcilePendingClaimsForRefundedOrder(db, order);
      const current = await db.query.orders.findFirst({
        where: eq(orders.id, order.id),
      });
      return summarizeOrder(current ?? order);
    }
    if (
      order.paymentStatus !== "paid" &&
      order.paymentStatus !== "partially_refunded"
    ) {
      throw new Error("Only paid orders can be refunded");
    }
    if (!order.stripePaymentIntentId) {
      throw new Error("Order has no Stripe payment to refund");
    }
    if (!isStripeConfigured()) {
      throw new Error("Stripe test mode is not configured");
    }
    const paymentIntentId = order.stripePaymentIntentId;

    await recoverStaleOrderRefundClaims(db, order);
    order = await db.query.orders.findFirst({
      where: eq(orders.id, data.orderId),
    });
    if (!order) {
      throw new Error("Order not found");
    }
    if (order.paymentStatus === "refunded") {
      return summarizeOrder(order);
    }

    const { claim } = await claimOrderRefund(db, {
      amountCents: data.amountCents ?? null,
      orderId: order.id,
      refundKey: data.refundKey,
    });
    if (claim.status === "succeeded") {
      const current = await db.query.orders.findFirst({
        where: eq(orders.id, order.id),
      });
      return current ? summarizeOrder(current) : null;
    }
    if (claim.status === "failed") {
      throw new Error(
        "This refund attempt failed at Stripe. Start a new refund."
      );
    }

    // The persistent claim stays pending if Stripe or the response fails, so
    // retrying the same refundKey resumes the same Stripe idempotency key.
    // Definitive 4xx rejections (other than lock/rate-limit contention) mean
    // Stripe did not create the refund, so the claim is released.
    let refund: StripeRefund;
    try {
      refund = await createStripeRefund({
        amountCents: claim.amountCents,
        idempotencyKey: `admin-refund:${order.id}:${claim.refundKey}`,
        metadata: { claimId: claim.id, refundKey: claim.refundKey },
        orderId: order.id,
        paymentIntentId,
      });
    } catch (error) {
      if (isDefinitiveStripeRejection(error)) {
        await failOrderRefundClaim(db, claim, (error as Error).message);
      }
      throw error;
    }
    const completed = await completeOrderRefundClaim(db, {
      claimId: claim.id,
      orderId: order.id,
      paymentIntentId: refund.payment_intent ?? order.stripePaymentIntentId,
      refundId: refund.id,
      stripeStatus: refund.status,
    });
    if (completed.status === "failed") {
      throw new Error(`Stripe refund ${refund.status}. Start a new refund.`);
    }
    if (completed.refunded) {
      await auditAction({
        action: "order.refunded",
        actorUserId: context.session?.user.id,
        details: {
          amountCents: refund.amount,
          refundId: refund.id,
          refundKey: data.refundKey,
        },
        entityId: order.id,
        entityType: "order",
      });
    }
    return completed.order ? summarizeOrder(completed.order) : null;
  });
