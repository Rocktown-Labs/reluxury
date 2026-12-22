/* oxlint-disable complexity */
import { getConfiguredAdminEmails } from "@reluxury/auth/mail";
import {
  cartItems,
  consignmentItems,
  eventRegistrations,
  events,
  notificationOutbox,
  orderItems,
  orderRefunds,
  orders,
  products,
} from "@reluxury/db/schema";
import {
  orderConfirmationHtml,
  workshopConfirmHtml,
} from "@reluxury/transactional";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { auditAction } from "@/lib/audit";
import {
  applyRefundToSellerPayouts,
  recordConsignmentPayoutsForOrderPaid,
  syncSellerAccountFromStripe,
  syncTransferPayoutFromStripe,
} from "@/lib/connect";
import type { AppDb } from "@/lib/db";
import {
  listStripeRefunds,
  retrieveStripeRefund,
  StripeRequestError,
} from "@/lib/stripe";
import type {
  StripeConnectAccount,
  StripeRefund,
  StripeTransfer,
} from "@/lib/stripe";
import { WORKSHOP_PRODUCT_CATEGORY_ID } from "@/lib/workshops";

export interface StripeWebhookEvent {
  data: { object: Record<string, unknown> };
  id: string;
  livemode?: boolean;
  type: string;
}

type OrderRow = typeof orders.$inferSelect;

interface LowStockAlert {
  quantity: number;
  title: string;
}

function adminRecipient(): string | null {
  return getConfiguredAdminEmails()[0] ?? null;
}

function stripeId(value: unknown): string | null {
  if (typeof value === "string" && value) {
    return value;
  }
  if (
    value &&
    typeof value === "object" &&
    "id" in value &&
    typeof (value as { id?: unknown }).id === "string"
  ) {
    return (value as { id: string }).id;
  }
  return null;
}

function orderIdFromSession(object: Record<string, unknown>): string | null {
  const metadata = object.metadata as
    | Record<string, unknown>
    | null
    | undefined;
  const fromMetadata = metadata?.orderId;
  if (typeof fromMetadata === "string" && fromMetadata) {
    return fromMetadata;
  }
  const reference = object.client_reference_id;
  return typeof reference === "string" && reference ? reference : null;
}

function refundIdFromCharge(object: Record<string, unknown>): string | null {
  const refunds = object.refunds as { data?: unknown[] } | null | undefined;
  const first = refunds?.data?.[0];
  if (first && typeof first === "object" && "id" in first) {
    const { id } = first as { id?: unknown };
    return typeof id === "string" ? id : null;
  }
  return null;
}

interface RefundMetadata {
  claimId?: string | null;
  orderId?: string | null;
  refundKey?: string | null;
}

interface StripeRefundEntry {
  amount?: number | null;
  id: string;
  metadata?: RefundMetadata | null;
  status?: string | null;
}

function normalizeRefundMetadata(value: unknown): RefundMetadata | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  return {
    claimId: typeof record.claimId === "string" ? record.claimId : null,
    orderId: typeof record.orderId === "string" ? record.orderId : null,
    refundKey: typeof record.refundKey === "string" ? record.refundKey : null,
  };
}

function refundEntriesFromCharge(
  object: Record<string, unknown>
): StripeRefundEntry[] {
  const refunds = object.refunds as { data?: unknown[] } | null | undefined;
  if (!Array.isArray(refunds?.data)) {
    return [];
  }
  const entries: StripeRefundEntry[] = [];
  for (const item of refunds.data) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id) {
      continue;
    }
    entries.push({
      amount: typeof record.amount === "number" ? record.amount : null,
      id: record.id,
      metadata: normalizeRefundMetadata(record.metadata),
      status: typeof record.status === "string" ? record.status : null,
    });
  }
  return entries;
}

function refundsFromChargeHasMore(object: Record<string, unknown>): boolean {
  const refunds = object.refunds as { has_more?: unknown } | null | undefined;
  return refunds?.has_more === true;
}

function orderIdFromCharge(object: Record<string, unknown>): string | null {
  const metadata = object.metadata as
    | Record<string, unknown>
    | null
    | undefined;
  return typeof metadata?.orderId === "string" && metadata.orderId
    ? metadata.orderId
    : null;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export async function captureNotification(
  db: AppDb,
  input: {
    dedupeKey: string;
    html: string;
    kind: string;
    orderId: string;
    recipient: string | null;
    subject: string;
  }
): Promise<void> {
  if (!input.recipient) {
    // No admin inbox configured: never fall back to a hardcoded mailbox.
    return;
  }
  await db
    .insert(notificationOutbox)
    .values({
      dedupeKey: input.dedupeKey,
      html: input.html,
      id: crypto.randomUUID(),
      kind: input.kind,
      orderId: input.orderId,
      recipient: input.recipient,
      status: "captured",
      subject: input.subject,
    })
    .onConflictDoNothing();
}

export async function captureLowStockNotifications(
  db: AppDb,
  orderId: string,
  alerts: LowStockAlert[]
): Promise<void> {
  if (alerts.length === 0) {
    return;
  }
  await captureNotification(db, {
    dedupeKey: "admin_low_stock",
    html: `<div style="font-family:sans-serif"><h2>Low stock alert</h2><p>${alerts
      .map((alert) => `${escapeHtml(alert.title)}: ${alert.quantity} left`)
      .join("<br/>")}</p></div>`,
    kind: "admin_low_stock",
    orderId,
    recipient: adminRecipient(),
    subject: `[ReLUXURY Admin] Low stock alert — ${alerts.length} product(s)`,
  });
}

async function workshopItems(
  db: AppDb,
  itemRows: (typeof orderItems.$inferSelect)[]
) {
  if (itemRows.length === 0) {
    return { workshopEvents: new Map(), workshopIds: new Set<string>() };
  }
  const productIds = [...new Set(itemRows.map((item) => item.productId))];
  const catalogProducts = await db.query.products.findMany({
    columns: { categoryId: true, id: true },
    where: inArray(products.id, productIds),
  });
  const workshopIds = new Set(
    catalogProducts
      .filter((product) => product.categoryId === WORKSHOP_PRODUCT_CATEGORY_ID)
      .map((product) => product.id)
  );
  const eventRows =
    workshopIds.size > 0
      ? await db.query.events.findMany({
          where: inArray(events.id, [...workshopIds]),
        })
      : [];
  return {
    workshopEvents: new Map(eventRows.map((event) => [event.id, event])),
    workshopIds,
  };
}

export async function capturePaidOrderNotifications(
  db: AppDb,
  order: OrderRow
): Promise<void> {
  const items = await db.query.orderItems.findMany({
    where: eq(orderItems.orderId, order.id),
  });
  const { workshopIds, workshopEvents } = await workshopItems(db, items);

  await captureNotification(db, {
    dedupeKey: "order_confirmation",
    html: orderConfirmationHtml({
      customerName: order.name,
      deliveryMethod: order.deliveryMethod,
      items: items.map((item) => ({
        price: item.price,
        quantity: item.quantity,
        title: item.title,
      })),
      orderNumber: order.orderNumber,
      total: order.total,
    }),
    kind: "order_confirmation",
    orderId: order.id,
    recipient: order.email,
    subject: `Order ${order.orderNumber} confirmed — ReLUXURY`,
  });

  for (const item of items) {
    if (!workshopIds.has(item.productId)) {
      continue;
    }
    const startDate = workshopEvents.get(item.productId)?.startDate;
    await captureNotification(db, {
      dedupeKey: `workshop_confirmation:${item.productId}`,
      html: workshopConfirmHtml({
        attendeeName: order.name,
        startDate: startDate
          ? new Date(startDate).toLocaleString("en-US", {
              dateStyle: "full",
              timeStyle: "short",
              timeZone: "America/Chicago",
            })
          : "See your dashboard for date and time",
        title: item.title,
      }),
      kind: "workshop_confirmation",
      orderId: order.id,
      recipient: order.email,
      subject: `You're registered — ${item.title}`,
    });
  }

  const workshopItemsList = items.filter((item) =>
    workshopIds.has(item.productId)
  );
  await captureNotification(db, {
    dedupeKey: "admin_new_order",
    html: `<div style="font-family:sans-serif"><h2>New paid order ${escapeHtml(order.orderNumber)}</h2><p>${escapeHtml(order.name)} (${escapeHtml(order.email)}) paid $${order.total.toFixed(2)} ${order.total > 0 ? "via Stripe Checkout" : "as a free order"} (${escapeHtml(order.deliveryMethod)}).</p><p>${items.map((item) => `${item.quantity} × ${escapeHtml(item.title)}`).join("<br/>")}</p></div>`,
    kind: "admin_new_order",
    orderId: order.id,
    recipient: adminRecipient(),
    subject: `[ReLUXURY Admin] New order ${order.orderNumber} — $${order.total.toFixed(2)}`,
  });

  if (workshopItemsList.length > 0) {
    await captureNotification(db, {
      dedupeKey: "admin_workshop_roster",
      html: `<div style="font-family:sans-serif"><h2>Workshop reservations confirmed</h2><p>Order ${escapeHtml(order.orderNumber)} for ${escapeHtml(order.email)} now has ${workshopItemsList.length} workshop line item(s) confirmed as paid.</p></div>`,
      kind: "admin_workshop_roster",
      orderId: order.id,
      recipient: adminRecipient(),
      subject: `[ReLUXURY Admin] Workshop roster updated — ${order.orderNumber}`,
    });
  }
}

export async function captureRefundNotifications(
  db: AppDb,
  order: OrderRow,
  refundedCents: number,
  refundId: string | null
): Promise<void> {
  const isFull = order.paymentStatus === "refunded";
  const dedupe = `refund:${refundId ?? refundedCents}`;
  await captureNotification(db, {
    dedupeKey: `${dedupe}:customer`,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><h1>${
      isFull ? "Refund processed" : "Partial refund processed"
    }</h1><p>Hi ${escapeHtml(order.name)}, we refunded $${(refundedCents / 100).toFixed(2)} for order <strong>${escapeHtml(order.orderNumber)}</strong>${
      isFull ? " and released its reservation." : "."
    }</p></div>`,
    kind: "refund_confirmation",
    orderId: order.id,
    recipient: order.email,
    subject: `Refund processed for order ${order.orderNumber} — ReLUXURY`,
  });
  await captureNotification(db, {
    dedupeKey: `${dedupe}:admin`,
    html: `<div style="font-family:sans-serif"><h2>Refund captured for ${escapeHtml(order.orderNumber)}</h2><p>$${(refundedCents / 100).toFixed(2)} refunded (${escapeHtml(order.paymentStatus)}). Stripe refund: ${escapeHtml(refundId ?? "pending")}.</p></div>`,
    kind: "admin_refund",
    orderId: order.id,
    recipient: adminRecipient(),
    subject: `[ReLUXURY Admin] Refund ${order.paymentStatus} — ${order.orderNumber}`,
  });
}

type BatchStatement = unknown;

async function runBatch(
  db: AppDb,
  statements: BatchStatement[]
): Promise<unknown[]> {
  if (statements.length === 0) {
    return [];
  }
  const batchDb = db as unknown as {
    batch: (items: BatchStatement[]) => Promise<unknown[]>;
  };
  return (await batchDb.batch(statements)) ?? [];
}

async function buildReservationRestoreStatements(
  db: AppDb,
  order: OrderRow,
  guard?: SQL
): Promise<BatchStatement[]> {
  const items = await db.query.orderItems.findMany({
    where: eq(orderItems.orderId, order.id),
  });
  const { workshopIds } = await workshopItems(db, items);
  const statements: BatchStatement[] = [];
  const effectiveGuard = guard ?? sql`1 = 1`;

  for (const item of items) {
    if (workshopIds.has(item.productId)) {
      continue;
    }
    statements.push(
      db
        .update(products)
        .set({ quantity: sql`${products.quantity} + ${item.quantity}` })
        .where(and(eq(products.id, item.productId), effectiveGuard))
    );
  }

  statements.push(
    db
      .update(consignmentItems)
      .set({ soldOrderId: null, status: "listed" })
      .where(
        and(
          eq(consignmentItems.soldOrderId, order.id),
          eq(consignmentItems.status, "sold_online"),
          effectiveGuard
        )
      )
  );

  if (order.userId && items.length > 0) {
    const nowMs = Date.now();
    for (const item of items) {
      statements.push(
        db.insert(cartItems).select(sql`
            SELECT
              ${nowMs},
              ${crypto.randomUUID()},
              ${item.productId},
              ${item.quantity},
              ${item.size},
              ${nowMs},
              ${order.userId}
            WHERE ${effectiveGuard}
              AND NOT EXISTS (
                SELECT 1 FROM cart_items
                WHERE user_id = ${order.userId}
                  AND product_id = ${item.productId}
                  AND size IS ${item.size}
              )
          `)
      );
    }
  }
  return statements;
}

export async function releaseOrderReservation(
  db: AppDb,
  orderId: string,
  options: { failureReason?: string; paymentStatus: "cancelled" | "failed" }
): Promise<boolean> {
  const order = await db.query.orders.findFirst({
    where: eq(orders.id, orderId),
  });
  if (
    !order ||
    order.reservationStatus !== "reserved" ||
    (order.paymentStatus !== "unpaid" &&
      order.paymentStatus !== "failed" &&
      order.paymentStatus !== "cancelled")
  ) {
    return false;
  }

  const items = await db.query.orderItems.findMany({
    where: eq(orderItems.orderId, order.id),
  });
  const { workshopIds } = await workshopItems(db, items);
  const nowMs = Date.now();
  // Every restore statement is guarded by the order still being reserved, and
  // the order update runs last in the same D1 batch (one transaction). A
  // crash/retry or concurrent release therefore restores stock and seats at
  // most once, and a failed statement rolls the whole release back.
  const orderGuard = sql`EXISTS (SELECT 1 FROM orders WHERE id = ${order.id} AND reservation_status = 'reserved' AND payment_status IN ('unpaid', 'failed', 'cancelled'))`;
  const statements: BatchStatement[] = [];

  for (const item of items) {
    if (workshopIds.has(item.productId)) {
      continue;
    }
    statements.push(
      db
        .update(products)
        .set({ quantity: sql`${products.quantity} + ${item.quantity}` })
        .where(and(eq(products.id, item.productId), orderGuard))
    );
  }

  statements.push(
    db
      .update(consignmentItems)
      .set({ soldOrderId: null, status: "listed" })
      .where(
        and(
          eq(consignmentItems.soldOrderId, order.id),
          eq(consignmentItems.status, "sold_online"),
          orderGuard
        )
      )
  );

  statements.push(
    db
      .update(eventRegistrations)
      .set({
        paymentStatus:
          options.paymentStatus === "failed" ? "failed" : "pending",
        status: "cancelled",
      })
      .where(
        and(
          eq(eventRegistrations.orderId, order.id),
          eq(eventRegistrations.status, "pending_payment"),
          orderGuard
        )
      )
  );

  if (order.userId && items.length > 0) {
    const existingCart = await db.query.cartItems.findMany({
      where: eq(cartItems.userId, order.userId),
    });
    const cartKeys = new Set(
      existingCart.map((line) => `${line.productId}:${line.size ?? ""}`)
    );
    for (const item of items) {
      const key = `${item.productId}:${item.size ?? ""}`;
      if (cartKeys.has(key)) {
        continue;
      }
      cartKeys.add(key);
      statements.push(
        db.insert(cartItems).select(sql`
            SELECT
              ${nowMs},
              ${crypto.randomUUID()},
              ${item.productId},
              ${item.quantity},
              ${item.size},
              ${nowMs},
              ${order.userId}
            WHERE ${orderGuard}
              AND NOT EXISTS (
                SELECT 1 FROM cart_items
                WHERE user_id = ${order.userId}
                  AND product_id = ${item.productId}
                  AND size IS ${item.size}
              )
          `)
      );
    }
  }

  statements.push(
    db
      .update(orders)
      .set({
        paymentFailureReason: options.failureReason ?? null,
        paymentStatus: options.paymentStatus,
        reservationStatus: "released",
        status: "cancelled",
      })
      .where(
        and(
          eq(orders.id, order.id),
          eq(orders.reservationStatus, "reserved"),
          inArray(orders.paymentStatus, ["unpaid", "failed", "cancelled"])
        )
      )
      .returning({ id: orders.id })
  );

  const results = await runBatch(db, statements);
  const last = results.at(-1);
  return Array.isArray(last) && last.length > 0;
}
export async function releaseExpiredOrderReservations(
  db: AppDb,
  nowMs: number = Date.now()
): Promise<string[]> {
  const stale = await db.query.orders.findMany({
    columns: { id: true },
    limit: 25,
    where: and(
      eq(orders.reservationStatus, "reserved"),
      eq(orders.paymentStatus, "unpaid"),
      lt(orders.stripeCheckoutExpiresAt, new Date(nowMs))
    ),
  });
  const released: string[] = [];
  for (const row of stale) {
    try {
      const didRelease = await releaseOrderReservation(db, row.id, {
        failureReason: "Checkout session expired",
        paymentStatus: "cancelled",
      });
      if (didRelease) {
        released.push(row.id);
      }
    } catch (error) {
      console.error("Failed to release expired reservation", row.id, error);
    }
  }
  return released;
}

export async function markOrderPaid(
  db: AppDb,
  input: {
    amountTotalCents?: number | null;
    orderId: string;
    paymentIntentId?: string | null;
    sessionId?: string | null;
  }
): Promise<OrderRow | null> {
  const order = await db.query.orders.findFirst({
    where: eq(orders.id, input.orderId),
  });
  if (!order) {
    return null;
  }
  if (
    typeof input.amountTotalCents === "number" &&
    input.amountTotalCents !== Math.round(order.total * 100)
  ) {
    throw new Error(
      `Stripe amount ${input.amountTotalCents} does not match order total ${Math.round(order.total * 100)}`
    );
  }

  const paymentIntentId = input.paymentIntentId ?? order.stripePaymentIntentId;
  const sessionId = input.sessionId ?? order.stripeCheckoutSessionId;

  if (order.reservationStatus === "released") {
    if (
      order.paymentStatus === "unpaid" ||
      order.paymentStatus === "failed" ||
      order.paymentStatus === "cancelled"
    ) {
      const [needsReview] = await db
        .update(orders)
        .set({
          paidAt: new Date(),
          paymentFailureReason:
            "Payment received after reservation release — manual review required",
          paymentStatus: "paid",
          stripeCheckoutSessionId: sessionId,
          stripePaymentIntentId: paymentIntentId,
        })
        .where(
          and(
            eq(orders.id, order.id),
            inArray(orders.paymentStatus, ["unpaid", "failed", "cancelled"])
          )
        )
        .returning();
      if (needsReview) {
        await captureNotification(db, {
          dedupeKey: "admin_payment_needs_review",
          html: `<div style="font-family:sans-serif"><h2>Payment needs review — ${escapeHtml(order.orderNumber)}</h2><p>Stripe captured $${order.total.toFixed(2)} after the reservation was released. Re-reserve or refund manually.</p></div>`,
          kind: "admin_payment_needs_review",
          orderId: order.id,
          recipient: adminRecipient(),
          subject: `[ReLUXURY Admin] Payment needs review — ${order.orderNumber}`,
        });
        return needsReview;
      }
    }
    return (
      (await db.query.orders.findFirst({ where: eq(orders.id, order.id) })) ??
      null
    );
  }

  if (
    order.paymentStatus === "unpaid" ||
    order.paymentStatus === "failed" ||
    order.paymentStatus === "cancelled"
  ) {
    const [paidUpdate] = await db
      .update(orders)
      .set({
        paidAt: new Date(),
        paymentFailureReason: null,
        paymentStatus: "paid",
        reservationStatus: "committed",
        status: order.status === "pending" ? "confirmed" : order.status,
        stripeCheckoutSessionId: sessionId,
        stripePaymentIntentId: paymentIntentId,
      })
      .where(
        and(
          eq(orders.id, order.id),
          eq(orders.reservationStatus, "reserved"),
          inArray(orders.paymentStatus, ["unpaid", "failed", "cancelled"])
        )
      )
      .returning({ id: orders.id });
    if (!paidUpdate) {
      const latest = await db.query.orders.findFirst({
        where: eq(orders.id, order.id),
      });
      if (
        latest?.reservationStatus === "released" &&
        (latest.paymentStatus === "unpaid" ||
          latest.paymentStatus === "failed" ||
          latest.paymentStatus === "cancelled")
      ) {
        // A cancellation/expiry released the hold between our read and update.
        // Re-enter the late-payment manual-review path instead of swallowing it.
        return markOrderPaid(db, input);
      }
    }
  }

  const current = await db.query.orders.findFirst({
    where: eq(orders.id, order.id),
  });
  if (!current) {
    return null;
  }
  if (
    current.paymentStatus !== "paid" &&
    current.paymentStatus !== "partially_refunded" &&
    current.paymentStatus !== "refunded"
  ) {
    return current;
  }

  await db
    .update(eventRegistrations)
    .set({ paymentStatus: "paid", status: "registered" })
    .where(
      and(
        eq(eventRegistrations.orderId, order.id),
        eq(eventRegistrations.status, "pending_payment")
      )
    );

  const items = await db.query.orderItems.findMany({
    where: eq(orderItems.orderId, order.id),
  });
  if (current.userId && items.length > 0) {
    for (const item of items) {
      await db
        .delete(cartItems)
        .where(
          and(
            eq(cartItems.userId, current.userId),
            eq(cartItems.productId, item.productId),
            item.size ? eq(cartItems.size, item.size) : isNull(cartItems.size)
          )
        );
    }
  }
  await capturePaidOrderNotifications(db, current);
  // Create one deduped seller payout obligation per consignment item sold.
  await recordConsignmentPayoutsForOrderPaid(db, current);
  return current;
}

type RefundClaimRow = typeof orderRefunds.$inferSelect;

export interface RefundListCache {
  listed: StripeRefund[] | null;
}

function matchRefundForClaim(
  refunds: StripeRefund[],
  claim: Pick<RefundClaimRow, "id" | "refundKey" | "stripeRefundId">
): StripeRefund | null {
  return (
    refunds.find(
      (candidate) =>
        candidate.metadata?.claimId === claim.id ||
        candidate.metadata?.refundKey === claim.refundKey ||
        (claim.stripeRefundId !== null && candidate.id === claim.stripeRefundId)
    ) ?? null
  );
}

/**
 * Finds the Stripe refund belonging to a claim, if Stripe already has one.
 * Claims that carry a Stripe refund id are refreshed directly; otherwise the
 * PaymentIntent's refunds are matched by the metadata this app attaches.
 * Callers that resolve several claims without creating refunds can share a
 * cache so the PaymentIntent's refunds are listed only once.
 */
export async function resolveStripeRefundForClaim(
  order: Pick<OrderRow, "stripePaymentIntentId">,
  claim: Pick<RefundClaimRow, "id" | "refundKey" | "stripeRefundId">,
  cache?: RefundListCache
): Promise<StripeRefund | null> {
  if (claim.stripeRefundId) {
    try {
      return await retrieveStripeRefund(claim.stripeRefundId);
    } catch (error) {
      if (!(error instanceof StripeRequestError) || error.status !== 404) {
        throw error;
      }
    }
  }
  if (!order.stripePaymentIntentId) {
    return null;
  }
  if (cache?.listed) {
    return matchRefundForClaim(cache.listed, claim);
  }
  const listed = await listStripeRefunds(order.stripePaymentIntentId);
  if (cache) {
    cache.listed = listed.data;
  }
  return matchRefundForClaim(listed.data, claim);
}

/**
 * Before booking a cumulative refund delta, resolve pending claims against
 * Stripe so a claim's own refund is recorded on the claim rather than being
 * double-booked as an external refund. List failures throw so the webhook is
 * retried by Stripe instead of silently skewing the ledger.
 */
async function reconcilePendingClaimsFromStripe(
  db: AppDb,
  order: OrderRow
): Promise<OrderRow> {
  if (!order.stripePaymentIntentId) {
    return order;
  }
  const pending = await db.query.orderRefunds.findMany({
    where: and(
      eq(orderRefunds.orderId, order.id),
      eq(orderRefunds.status, "pending")
    ),
  });
  if (pending.length === 0) {
    return order;
  }
  const listed = await listStripeRefunds(order.stripePaymentIntentId);
  let latest = order;
  for (const claim of pending) {
    const refund = matchRefundForClaim(listed.data, claim);
    if (!refund) {
      continue;
    }
    const completed = await completeOrderRefundClaim(db, {
      claimId: claim.id,
      orderId: order.id,
      paymentIntentId:
        refund.payment_intent ?? order.stripePaymentIntentId ?? null,
      refundId: refund.id,
      stripeStatus: refund.status,
    });
    if (completed.order) {
      latest = completed.order;
    }
  }
  return latest;
}

export interface ClaimOrderRefundResult {
  claim: RefundClaimRow;
  created: boolean;
  order: OrderRow;
}

/**
 * Atomically reserves refundable capacity for an idempotent refund attempt.
 * A single INSERT ... SELECT checks committed refunds plus pending claims, so
 * two different refund keys can never both claim the same remaining balance.
 */
export async function claimOrderRefund(
  db: AppDb,
  input: { amountCents?: number | null; orderId: string; refundKey: string }
): Promise<ClaimOrderRefundResult> {
  const requestedCents =
    typeof input.amountCents === "number"
      ? Math.round(input.amountCents)
      : null;
  if (
    requestedCents !== null &&
    (!Number.isSafeInteger(requestedCents) || requestedCents <= 0)
  ) {
    throw new Error("Refund amount must be a positive number of cents");
  }

  const claimId = crypto.randomUUID();
  const nowMs = Date.now();
  await db.run(sql`
    INSERT INTO order_refunds (
      id, order_id, refund_key, amount_cents, status, created_at, updated_at
    )
    SELECT
      ${claimId},
      eligible.id,
      ${input.refundKey},
      CASE
        WHEN ${requestedCents} IS NULL THEN eligible.remaining_cents
        ELSE ${requestedCents}
      END,
      'pending',
      ${nowMs},
      ${nowMs}
    FROM (
      SELECT
        o.id,
        CAST(
          ROUND(o.total * 100) - COALESCE((
            SELECT SUM(r.amount_cents)
            FROM order_refunds r
            WHERE r.order_id = o.id
              AND r.status IN ('pending', 'succeeded')
          ), 0) AS INTEGER
        ) AS remaining_cents
      FROM orders o
      WHERE o.id = ${input.orderId}
        AND o.payment_status IN ('paid', 'partially_refunded')
        AND o.stripe_payment_intent_id IS NOT NULL
    ) AS eligible
    WHERE eligible.remaining_cents > 0
      AND (${requestedCents} IS NULL OR eligible.remaining_cents >= ${requestedCents})
    ON CONFLICT(order_id, refund_key) DO NOTHING
  `);

  const claim = await db.query.orderRefunds.findFirst({
    where: and(
      eq(orderRefunds.orderId, input.orderId),
      eq(orderRefunds.refundKey, input.refundKey)
    ),
  });
  const order = await db.query.orders.findFirst({
    where: eq(orders.id, input.orderId),
  });
  if (!order) {
    throw new Error("Order not found");
  }
  if (claim) {
    if (
      claim.id !== claimId &&
      requestedCents !== null &&
      claim.amountCents !== requestedCents
    ) {
      throw new Error(
        "This refund key was already used for a different amount"
      );
    }
    return { claim, created: claim.id === claimId, order };
  }

  if (
    order.paymentStatus !== "paid" &&
    order.paymentStatus !== "partially_refunded"
  ) {
    throw new Error(
      order.paymentStatus === "refunded"
        ? "Nothing left to refund"
        : "Only paid orders can be refunded"
    );
  }
  if (!order.stripePaymentIntentId) {
    throw new Error("Order has no Stripe payment to refund");
  }
  const [used] = await db
    .select({
      total: sql<number>`COALESCE(SUM(${orderRefunds.amountCents}), 0)`,
    })
    .from(orderRefunds)
    .where(
      and(
        eq(orderRefunds.orderId, input.orderId),
        inArray(orderRefunds.status, ["pending", "succeeded"])
      )
    );
  const remainingCents =
    Math.round(order.total * 100) - Number(used?.total ?? 0);
  throw new Error(
    remainingCents <= 0
      ? "Nothing left to refund"
      : "Refund exceeds the remaining paid amount"
  );
}

async function buildOrderRefundApplyStatements(
  db: AppDb,
  order: OrderRow,
  input: { paymentIntentId?: string | null; refundId?: string | null }
): Promise<BatchStatement[]> {
  const totalCents = Math.round(order.total * 100);
  const succeededCentsSql = sql`COALESCE((SELECT SUM(r.amount_cents) FROM order_refunds r WHERE r.order_id = ${order.id} AND r.status = 'succeeded'), 0)`;
  const fullRefundSql = sql`(${succeededCentsSql} >= ${totalCents})`;
  const restoreGuard = sql`EXISTS (
    SELECT 1 FROM orders o
    WHERE o.id = ${order.id}
      AND o.reservation_status = 'committed'
      AND ${succeededCentsSql} >= ${totalCents}
  )`;
  const restoreStatements = await buildReservationRestoreStatements(
    db,
    order,
    restoreGuard
  );
  return [
    db
      .update(eventRegistrations)
      .set({ paymentStatus: "refunded", status: "cancelled" })
      .where(and(eq(eventRegistrations.orderId, order.id), fullRefundSql)),
    ...restoreStatements,
    db
      .update(orders)
      .set({
        paymentStatus: sql<string>`CASE WHEN ${fullRefundSql} THEN 'refunded' ELSE 'partially_refunded' END`,
        refundedAmount: sql<number>`(${succeededCentsSql}) / 100.0`,
        reservationStatus: sql<string>`CASE WHEN ${fullRefundSql} THEN 'released' ELSE reservation_status END`,
        status: sql<string>`CASE WHEN ${fullRefundSql} THEN 'cancelled' ELSE status END`,
        stripePaymentIntentId: sql<
          string | null
        >`COALESCE(${input.paymentIntentId ?? null}, stripe_payment_intent_id)`,
        stripeRefundId: sql<
          string | null
        >`COALESCE(${input.refundId ?? null}, stripe_refund_id)`,
        updatedAt: new Date(),
      })
      .where(and(eq(orders.id, order.id), sql`${succeededCentsSql} > 0`))
      .returning(),
  ];
}

export async function failOrderRefundClaim(
  db: AppDb,
  claim: Pick<RefundClaimRow, "id">,
  reason: string,
  stripeStatus: "canceled" | "failed" = "failed"
): Promise<void> {
  await db
    .update(orderRefunds)
    .set({
      lastError: reason,
      status: "failed",
      stripeStatus,
      updatedAt: new Date(),
    })
    .where(
      and(eq(orderRefunds.id, claim.id), eq(orderRefunds.status, "pending"))
    );
}

export async function completeOrderRefundClaim(
  db: AppDb,
  input: {
    actorUserId?: string | null;
    claimId: string;
    orderId: string;
    paymentIntentId?: string | null;
    refundId?: string | null;
    stripeStatus?: string | null;
  }
): Promise<{
  order: OrderRow | null;
  refunded: boolean;
  status: "failed" | "pending" | "succeeded";
}> {
  const claim = await db.query.orderRefunds.findFirst({
    where: and(
      eq(orderRefunds.id, input.claimId),
      eq(orderRefunds.orderId, input.orderId)
    ),
  });
  const order = await db.query.orders.findFirst({
    where: eq(orders.id, input.orderId),
  });
  if (!claim || !order) {
    return { order: order ?? null, refunded: false, status: "failed" };
  }
  const stripeStatus = input.stripeStatus ?? "succeeded";
  if (claim.status === "succeeded") {
    // The claim batch may have committed before a previous payout-ledger
    // adjustment failed; the helper is idempotent, so heal on retries too.
    await applyRefundToSellerPayouts(db, order.id);
    return { order, refunded: false, status: "succeeded" };
  }
  if (claim.status === "failed" && stripeStatus !== "succeeded") {
    return { order, refunded: false, status: "failed" };
  }

  if (stripeStatus === "failed" || stripeStatus === "canceled") {
    await failOrderRefundClaim(
      db,
      claim,
      `Stripe refund ${stripeStatus}`,
      stripeStatus
    );
    return { order, refunded: false, status: "failed" };
  }
  if (stripeStatus !== "succeeded") {
    await db
      .update(orderRefunds)
      .set({
        stripeRefundId: sql<
          string | null
        >`COALESCE(${input.refundId ?? null}, stripe_refund_id)`,
        stripeStatus,
        updatedAt: new Date(),
      })
      .where(
        and(eq(orderRefunds.id, claim.id), eq(orderRefunds.status, "pending"))
      );
    return { order, refunded: false, status: "pending" };
  }

  const statements: BatchStatement[] = [];
  if (input.refundId) {
    // A webhook can arrive before the admin response records the claim's
    // Stripe refund id. Absorb any provisional external ledger row for the
    // same Stripe refund so the amount is counted once.
    statements.push(
      db
        .delete(orderRefunds)
        .where(
          and(
            eq(orderRefunds.orderId, order.id),
            eq(orderRefunds.stripeRefundId, input.refundId),
            sql`${orderRefunds.id} != ${claim.id}`
          )
        )
    );
  }
  const claimUpdateIndex = statements.length;
  statements.push(
    db
      .update(orderRefunds)
      .set({
        lastError: null,
        status: "succeeded",
        stripeRefundId: input.refundId ?? claim.stripeRefundId,
        stripeStatus: "succeeded",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(orderRefunds.id, claim.id),
          eq(orderRefunds.orderId, order.id),
          inArray(orderRefunds.status, ["pending", "failed"])
        )
      )
      .returning()
  );
  statements.push(
    ...(await buildOrderRefundApplyStatements(db, order, {
      paymentIntentId: input.paymentIntentId,
      refundId: input.refundId,
    }))
  );

  const results = await runBatch(db, statements);
  const changedRows = results[claimUpdateIndex];
  const changed = Array.isArray(changedRows) && changedRows.length > 0;
  const last = results.at(-1);
  const updated =
    Array.isArray(last) && last.length > 0
      ? (last[0] as OrderRow)
      : await db.query.orders.findFirst({ where: eq(orders.id, order.id) });
  if (changed && updated) {
    const refundId = input.refundId ?? claim.stripeRefundId ?? null;
    await captureRefundNotifications(db, updated, claim.amountCents, refundId);
    // The guarded claim transition is the single place a refund becomes
    // succeeded, so auditing here records exactly one entry no matter whether
    // the admin call, webhook, or stale-claim recovery finalized it first.
    await auditAction({
      action: "order.refunded",
      actorUserId: input.actorUserId ?? null,
      details: {
        amountCents: claim.amountCents,
        claimId: claim.id,
        refundId,
        refundKey: claim.refundKey,
      },
      entityId: order.id,
      entityType: "order",
    });
    // Shrink or reverse unpaid seller payouts for refunded consignment sales.
    await applyRefundToSellerPayouts(db, order.id);
  }
  return { order: updated ?? null, refunded: changed, status: "succeeded" };
}

async function findRefundLedgerRow(
  db: AppDb,
  orderId: string,
  input: {
    claimId?: string | null;
    refundId?: string | null;
    refundKey?: string | null;
  }
): Promise<RefundClaimRow | null> {
  if (input.refundId) {
    const row = await db.query.orderRefunds.findFirst({
      where: and(
        eq(orderRefunds.orderId, orderId),
        eq(orderRefunds.stripeRefundId, input.refundId)
      ),
    });
    if (row) {
      return row;
    }
  }
  if (input.claimId) {
    const row = await db.query.orderRefunds.findFirst({
      where: and(
        eq(orderRefunds.orderId, orderId),
        eq(orderRefunds.id, input.claimId)
      ),
    });
    if (row) {
      return row;
    }
  }
  if (input.refundKey) {
    const row = await db.query.orderRefunds.findFirst({
      where: and(
        eq(orderRefunds.orderId, orderId),
        eq(orderRefunds.refundKey, input.refundKey)
      ),
    });
    if (row) {
      return row;
    }
  }
  return null;
}

async function recordExternalSucceededRefund(
  db: AppDb,
  order: OrderRow,
  input: {
    amountCents: number;
    cumulative?: boolean;
    paymentIntentId?: string | null;
    refundId?: string | null;
  }
): Promise<OrderRow> {
  const amountCents = Math.max(0, Math.round(input.amountCents));
  if (amountCents <= 0) {
    return order;
  }
  const refundKey = input.refundId
    ? `stripe:${input.refundId}`
    : `stripe:amount:${amountCents}`;
  const rowId = crypto.randomUUID();
  const nowMs = Date.now();
  // Cumulative webhooks carry Stripe's total amount_refunded. Pending claims
  // were already reconciled against Stripe above; subtract succeeded rows plus
  // any still-pending claim that already points at a Stripe refund, because
  // that refund may be part of this cumulative total.
  const ledgerSumSql = sql`COALESCE((SELECT SUM(r.amount_cents) FROM order_refunds r WHERE r.order_id = eligible.id AND (r.status = 'succeeded' OR (r.status = 'pending' AND r.stripe_refund_id IS NOT NULL))), 0)`;
  const amountSql = input.cumulative
    ? sql`(${amountCents} - ${ledgerSumSql})`
    : sql`${amountCents}`;
  const positiveGuardSql = input.cumulative
    ? sql`(${amountCents} - ${ledgerSumSql}) > 0`
    : sql`1 = 1`;
  const refundIdGuard = input.refundId
    ? sql`AND NOT EXISTS (
        SELECT 1 FROM order_refunds r
        WHERE r.stripe_refund_id = ${input.refundId}
      )`
    : sql``;

  const insertStatement = db
    .insert(orderRefunds)
    .select(sql`
      SELECT
        ${amountSql},
        ${nowMs},
        ${rowId},
        NULL,
        eligible.id,
        ${refundKey},
        'succeeded',
        ${input.refundId ?? null},
        'succeeded',
        ${nowMs}
      FROM (SELECT o.id FROM orders o WHERE o.id = ${order.id}) AS eligible
      WHERE ${positiveGuardSql}
        AND NOT EXISTS (
          SELECT 1 FROM order_refunds r
          WHERE r.order_id = eligible.id AND r.refund_key = ${refundKey}
        )
        ${refundIdGuard}
    `)
    .onConflictDoNothing();
  const applyStatements = await buildOrderRefundApplyStatements(db, order, {
    paymentIntentId: input.paymentIntentId,
    refundId: input.refundId,
  });
  const results = await runBatch(db, [insertStatement, ...applyStatements]);
  const last = results.at(-1);
  const updated =
    Array.isArray(last) && last.length > 0
      ? (last[0] as OrderRow)
      : await db.query.orders.findFirst({ where: eq(orders.id, order.id) });
  const ledgerRow = await db.query.orderRefunds.findFirst({
    where: and(
      eq(orderRefunds.orderId, order.id),
      eq(orderRefunds.refundKey, refundKey)
    ),
  });
  if (updated && ledgerRow?.status === "succeeded") {
    await captureRefundNotifications(
      db,
      updated,
      ledgerRow.amountCents,
      input.refundId ?? ledgerRow.stripeRefundId ?? null
    );
  }
  if (updated) {
    await applyRefundToSellerPayouts(db, order.id);
  }
  return updated ?? order;
}

async function reconcileSingleStripeRefund(
  db: AppDb,
  order: OrderRow,
  input: {
    amountCents: number;
    cumulative?: boolean;
    paymentIntentId?: string | null;
    refundId?: string | null;
    refundMetadata?: RefundMetadata | null;
    stripeStatus?: string | null;
  }
): Promise<OrderRow> {
  const row = await findRefundLedgerRow(db, order.id, {
    claimId: input.refundMetadata?.claimId,
    refundId: input.refundId,
    refundKey: input.refundMetadata?.refundKey,
  });
  const stripeStatus = input.stripeStatus ?? "succeeded";
  if (row) {
    if (row.status === "succeeded") {
      if (stripeStatus === "succeeded") {
        // Heal payout adjustments if the original refund path committed the
        // ledger before applyRefundToSellerPayouts threw.
        await applyRefundToSellerPayouts(db, order.id);
      }
      return order;
    }
    // A failed claim is terminal for failed/canceled statuses, but if Stripe
    // later confirms the refund succeeded (for example after an ambiguous
    // error or a stale-claim race) the ledger must be reconciled to match.
    if (row.status === "failed" && stripeStatus !== "succeeded") {
      return order;
    }
    if (stripeStatus === "failed" || stripeStatus === "canceled") {
      await failOrderRefundClaim(
        db,
        row,
        `Stripe refund ${stripeStatus}`,
        stripeStatus
      );
      return order;
    }
    if (stripeStatus !== "succeeded") {
      await db
        .update(orderRefunds)
        .set({
          stripeRefundId: sql<
            string | null
          >`COALESCE(${input.refundId ?? null}, stripe_refund_id)`,
          stripeStatus,
          updatedAt: new Date(),
        })
        .where(
          and(eq(orderRefunds.id, row.id), eq(orderRefunds.status, "pending"))
        );
      return order;
    }
    const completed = await completeOrderRefundClaim(db, {
      claimId: row.id,
      orderId: order.id,
      paymentIntentId: input.paymentIntentId,
      refundId: input.refundId ?? row.stripeRefundId,
      stripeStatus: "succeeded",
    });
    return completed.order ?? order;
  }
  if (stripeStatus !== "succeeded") {
    return order;
  }
  return recordExternalSucceededRefund(db, order, {
    amountCents: input.amountCents,
    cumulative: input.cumulative,
    paymentIntentId: input.paymentIntentId,
    refundId: input.refundId,
  });
}

export async function reconcileStripeRefundEvent(
  db: AppDb,
  input: {
    amountCents: number;
    cumulative?: boolean;
    orderId?: string | null;
    paymentIntentId?: string | null;
    refundId?: string | null;
    refundMetadata?: RefundMetadata | null;
    refunds?: StripeRefundEntry[];
    refundsTruncated?: boolean;
    stripeStatus?: string | null;
  }
): Promise<OrderRow | null> {
  let order: OrderRow | undefined;
  if (input.orderId) {
    order = await db.query.orders.findFirst({
      where: eq(orders.id, input.orderId),
    });
  }
  if (!order && input.paymentIntentId) {
    order = await db.query.orders.findFirst({
      where: eq(orders.stripePaymentIntentId, input.paymentIntentId),
    });
  }
  if (!order) {
    return null;
  }

  const entries = input.refunds ?? [];
  const haveAllAmounts =
    entries.length > 0 &&
    entries.every((entry) => typeof entry.amount === "number");
  if (haveAllAmounts && input.refundsTruncated !== true) {
    let latest = order;
    for (const entry of entries) {
      latest = await reconcileSingleStripeRefund(db, latest, {
        amountCents: entry.amount as number,
        cumulative: false,
        paymentIntentId: input.paymentIntentId,
        refundId: entry.id,
        refundMetadata: entry.metadata ?? null,
        stripeStatus: entry.status ?? "succeeded",
      });
    }
    return latest;
  }

  // Cumulative events carry Stripe's total amount_refunded rather than one
  // refund. Resolve pending claims against Stripe first, then book only the
  // remainder that is not already represented in the ledger (succeeded rows
  // plus pending claims already linked to a Stripe refund).
  if (input.cumulative) {
    const reconciledOrder = await reconcilePendingClaimsFromStripe(db, order);
    const candidateRefundId = input.refundId ?? entries[0]?.id ?? null;
    let externalRefundId: string | null = candidateRefundId;
    if (candidateRefundId) {
      const existing = await db.query.orderRefunds.findFirst({
        where: and(
          eq(orderRefunds.orderId, reconciledOrder.id),
          eq(orderRefunds.stripeRefundId, candidateRefundId)
        ),
      });
      if (existing) {
        externalRefundId = null;
      }
    }
    return recordExternalSucceededRefund(db, reconciledOrder, {
      amountCents: input.amountCents,
      cumulative: true,
      paymentIntentId: input.paymentIntentId,
      refundId: externalRefundId,
    });
  }

  const metadata = input.refundMetadata ?? entries[0]?.metadata ?? null;
  return reconcileSingleStripeRefund(db, order, {
    amountCents: input.amountCents,
    cumulative: false,
    paymentIntentId: input.paymentIntentId,
    refundId: input.refundId ?? entries[0]?.id ?? null,
    refundMetadata: metadata,
    stripeStatus: input.stripeStatus ?? entries[0]?.status ?? "succeeded",
  });
}

export async function processStripeEvent(
  db: AppDb,
  event: StripeWebhookEvent
): Promise<void> {
  const { object } = event.data;
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const orderId = orderIdFromSession(object);
      if (!orderId) {
        return;
      }
      if (
        object.payment_status === "paid" ||
        object.payment_status === "no_payment_required"
      ) {
        await markOrderPaid(db, {
          amountTotalCents:
            typeof object.amount_total === "number"
              ? object.amount_total
              : null,
          orderId,
          paymentIntentId: stripeId(object.payment_intent),
          sessionId: stripeId(object.id),
        });
      }
      return;
    }
    case "checkout.session.async_payment_failed": {
      const orderId = orderIdFromSession(object);
      if (orderId) {
        await releaseOrderReservation(db, orderId, {
          failureReason: "Payment failed",
          paymentStatus: "failed",
        });
      }
      return;
    }
    case "checkout.session.expired": {
      const orderId = orderIdFromSession(object);
      if (orderId) {
        await releaseOrderReservation(db, orderId, {
          failureReason: "Checkout session expired",
          paymentStatus: "cancelled",
        });
      }
      return;
    }
    case "charge.refunded": {
      await reconcileStripeRefundEvent(db, {
        amountCents:
          typeof object.amount_refunded === "number"
            ? object.amount_refunded
            : (() => {
                throw new Error("charge.refunded missing amount_refunded");
              })(),
        cumulative: true,
        orderId: orderIdFromCharge(object),
        paymentIntentId: stripeId(object.payment_intent),
        refundId: refundIdFromCharge(object),
        refunds: refundEntriesFromCharge(object),
        refundsTruncated: refundsFromChargeHasMore(object),
      });
      return;
    }
    case "charge.refund.updated":
    case "refund.updated": {
      const metadata = normalizeRefundMetadata(object.metadata);
      await reconcileStripeRefundEvent(db, {
        amountCents:
          typeof object.amount === "number" ? Math.round(object.amount) : 0,
        cumulative: false,
        orderId: metadata?.orderId ?? orderIdFromCharge(object),
        paymentIntentId: stripeId(object.payment_intent),
        refundId: stripeId(object.id),
        refundMetadata: metadata,
        stripeStatus:
          typeof object.status === "string" ? object.status : "succeeded",
      });
      return;
    }
    case "payment_intent.payment_failed": {
      const orderId = orderIdFromCharge(object);
      if (!orderId) {
        return;
      }
      await db
        .update(orders)
        .set({ paymentFailureReason: "Payment attempt failed" })
        .where(
          and(
            eq(orders.id, orderId),
            inArray(orders.paymentStatus, ["unpaid", "failed"])
          )
        );
      return;
    }
    case "account.updated": {
      const account = object as unknown as StripeConnectAccount;
      if (account?.id) {
        await syncSellerAccountFromStripe(db, account);
      }
      return;
    }
    case "transfer.created":
    case "transfer.updated":
    case "transfer.reversed": {
      const transfer = object as unknown as StripeTransfer;
      if (transfer?.id) {
        await syncTransferPayoutFromStripe(db, transfer, event.type);
      }
      return;
    }
    default: {
      console.log(`Stripe event ignored: ${event.type}`);
    }
  }
}
