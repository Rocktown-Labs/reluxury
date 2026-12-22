/* oxlint-disable complexity */
import {
  cartItems,
  consignmentItems,
  eventRegistrations,
  events,
  notificationOutbox,
  orderItems,
  orders,
  products,
} from "@reluxury/db/schema";
import { env } from "@reluxury/env/server";
import {
  orderConfirmationHtml,
  workshopConfirmHtml,
} from "@reluxury/transactional";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import type { AppDb } from "@/lib/db";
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

function runtimeEnv(): Record<string, string | undefined> {
  return env as unknown as Record<string, string | undefined>;
}

function adminRecipient(): string {
  const raw = runtimeEnv().ADMIN_EMAILS;
  if (typeof raw !== "string") {
    return "admin@reluxury.shop";
  }
  return (
    raw
      .split(",")
      .map((part) => part.trim())
      .find(Boolean) ?? "admin@reluxury.shop"
  );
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
  const refunds = object.refunds as
    | { data?: { id?: unknown }[] }
    | null
    | undefined;
  const first = refunds?.data?.[0];
  return typeof first?.id === "string" ? first.id : null;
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
    recipient: string;
    subject: string;
  }
): Promise<void> {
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
  order: OrderRow
): Promise<BatchStatement[]> {
  const items = await db.query.orderItems.findMany({
    where: eq(orderItems.orderId, order.id),
  });
  const { workshopIds } = await workshopItems(db, items);
  const statements: BatchStatement[] = [];

  for (const item of items) {
    if (workshopIds.has(item.productId)) {
      continue;
    }
    statements.push(
      db
        .update(products)
        .set({ quantity: sql`${products.quantity} + ${item.quantity}` })
        .where(eq(products.id, item.productId))
    );
  }

  statements.push(
    db
      .update(consignmentItems)
      .set({ soldOrderId: null, status: "listed" })
      .where(
        and(
          eq(consignmentItems.soldOrderId, order.id),
          eq(consignmentItems.status, "sold_online")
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
        db.insert(cartItems).values({
          id: crypto.randomUUID(),
          productId: item.productId,
          quantity: item.quantity,
          size: item.size,
          userId: order.userId,
        })
      );
    }
  }
  return statements;
}

async function restoreOrderInventoryAndSeats(
  db: AppDb,
  order: OrderRow
): Promise<void> {
  const statements = await buildReservationRestoreStatements(db, order);
  await runBatch(db, statements);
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
        db.run(sql`
          INSERT INTO cart_items (id, user_id, product_id, quantity, size, created_at, updated_at)
          SELECT ${crypto.randomUUID()}, ${order.userId}, ${item.productId}, ${item.quantity}, ${item.size}, ${nowMs}, ${nowMs}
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
  return current;
}

export async function applyOrderRefund(
  db: AppDb,
  input: {
    amountCents: number;
    orderId?: string | null;
    paymentIntentId?: string | null;
    refundId?: string | null;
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
  if (
    input.refundId &&
    order.stripeRefundId === input.refundId &&
    (order.paymentStatus === "refunded" ||
      order.paymentStatus === "partially_refunded")
  ) {
    return order;
  }

  const totalCents = Math.round(order.total * 100);
  const previousRefundedCents = Math.round(order.refundedAmount * 100);
  const requestedCents = Math.max(0, Math.round(input.amountCents));
  const refundedCents = Math.min(
    totalCents,
    Math.max(previousRefundedCents, requestedCents)
  );
  if (refundedCents === previousRefundedCents) {
    return order;
  }
  const isFullRefund = refundedCents >= totalCents;
  const paymentStatus = isFullRefund ? "refunded" : "partially_refunded";
  const refundedAmount = refundedCents / 100;
  const refundDeltaCents = refundedCents - previousRefundedCents;

  const shouldRelease = isFullRefund && order.reservationStatus !== "released";
  const [updated] = await db
    .update(orders)
    .set({
      paymentStatus,
      refundedAmount,
      reservationStatus: isFullRefund ? "released" : order.reservationStatus,
      status: isFullRefund ? "cancelled" : order.status,
      stripePaymentIntentId:
        input.paymentIntentId ?? order.stripePaymentIntentId,
      stripeRefundId: input.refundId ?? order.stripeRefundId,
    })
    .where(eq(orders.id, order.id))
    .returning();
  if (!updated) {
    return null;
  }

  if (isFullRefund) {
    await db
      .update(eventRegistrations)
      .set({ paymentStatus: "refunded", status: "cancelled" })
      .where(eq(eventRegistrations.orderId, order.id));
  }
  if (shouldRelease) {
    await restoreOrderInventoryAndSeats(db, updated);
  }

  await captureRefundNotifications(
    db,
    updated,
    refundDeltaCents,
    input.refundId ?? null
  );
  return updated;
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
      await applyOrderRefund(db, {
        amountCents:
          typeof object.amount_refunded === "number"
            ? object.amount_refunded
            : (() => {
                throw new Error("charge.refunded missing amount_refunded");
              })(),
        orderId: orderIdFromCharge(object),
        paymentIntentId: stripeId(object.payment_intent),
        refundId: refundIdFromCharge(object),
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
    default: {
      console.log(`Stripe event ignored: ${event.type}`);
    }
  }
}
