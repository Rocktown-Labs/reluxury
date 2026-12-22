/* oxlint-disable complexity */
import { createDb } from "@reluxury/db";
import { orders } from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { auditAction } from "@/lib/audit";
import { requireDb } from "@/lib/db";
import {
  applyOrderRefund,
  markOrderPaid,
  releaseExpiredOrderReservations,
  releaseOrderReservation,
} from "@/lib/payments";
import { requireStaffPermission } from "@/lib/staff-auth";
import {
  createStripeRefund,
  expireStripeCheckoutSession,
  isStripeConfigured,
  retrieveStripeCheckoutSession,
} from "@/lib/stripe";
import { authMiddleware } from "@/middleware/auth";

type OrderRow = typeof orders.$inferSelect;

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
    const order = await db.query.orders.findFirst({
      where: eq(orders.id, data.orderId),
    });
    if (!order) {
      throw new Error("Order not found");
    }
    if (order.paymentStatus === "refunded") {
      return summarizeOrder(order);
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
    const totalCents = Math.round(order.total * 100);
    const alreadyRefundedCents = Math.round(order.refundedAmount * 100);
    const remainingCents = totalCents - alreadyRefundedCents;
    const amountCents = data.amountCents ?? remainingCents;
    if (amountCents > remainingCents) {
      throw new Error("Refund exceeds the remaining paid amount");
    }
    if (amountCents <= 0) {
      throw new Error("Nothing left to refund");
    }

    const refund = await createStripeRefund({
      amountCents,
      idempotencyKey: `admin-refund:${order.id}:${data.refundKey}`,
      orderId: order.id,
      paymentIntentId: order.stripePaymentIntentId,
    });
    const updated = await applyOrderRefund(db, {
      amountCents: alreadyRefundedCents + refund.amount,
      orderId: order.id,
      paymentIntentId: refund.payment_intent ?? order.stripePaymentIntentId,
      refundId: refund.id,
    });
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
    return updated ? summarizeOrder(updated) : null;
  });
