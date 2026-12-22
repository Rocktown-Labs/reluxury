import {
  connectPayouts,
  connectSellers,
  consignmentItems,
  orderItems,
  orders,
} from "@reluxury/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  CONNECT_MANUAL_REVIEW_MARKER,
  parseRequirementsList,
} from "./connect-shared";
import { previewConsignmentSplit } from "./consignment";
import type { AppDb } from "./db";
import type { StripeConnectAccount, StripeTransfer } from "./stripe";

export type ConnectSellerRow = typeof connectSellers.$inferSelect;
export type ConnectPayoutRow = typeof connectPayouts.$inferSelect;
export type ConnectOnboardingStatus = ConnectSellerRow["onboardingStatus"];
export type ConnectPayoutStatus = ConnectPayoutRow["status"];

export function normalizeSellerEmail(
  email: string | null | undefined
): string | null {
  const normalized = email?.trim().toLowerCase() ?? "";
  return normalized.length > 0 ? normalized : null;
}

export interface StripeAccountState {
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
  disabledReason: string | null;
  onboardingStatus: ConnectOnboardingStatus;
  payoutsEnabled: boolean;
  requirementsDue: string[];
}

/**
 * Map a Stripe connected-account payload onto our onboarding state. Transfers
 * are only considered ready once Stripe reports payouts enabled, details
 * submitted, no currently/past due requirements and no disabled reason.
 * Seller accounts request the transfers capability only, so `charges_enabled`
 * is tracked for display but does not gate payouts.
 */
export function mapStripeAccountState(
  account: StripeConnectAccount
): StripeAccountState {
  const chargesEnabled = account.charges_enabled === true;
  const detailsSubmitted = account.details_submitted === true;
  const payoutsEnabled = account.payouts_enabled === true;
  const requirementsDue = [
    ...new Set([
      ...(account.requirements?.currently_due ?? []),
      ...(account.requirements?.past_due ?? []),
    ]),
  ];
  const disabledReason =
    account.disabled_reason ?? account.requirements?.disabled_reason ?? null;
  let onboardingStatus: ConnectOnboardingStatus = "pending";
  if (disabledReason) {
    onboardingStatus = "disabled";
  } else if (
    payoutsEnabled &&
    detailsSubmitted &&
    requirementsDue.length === 0
  ) {
    onboardingStatus = "enabled";
  } else if (detailsSubmitted) {
    onboardingStatus = "restricted";
  }
  return {
    chargesEnabled,
    detailsSubmitted,
    disabledReason,
    onboardingStatus,
    payoutsEnabled,
    requirementsDue,
  };
}

export function sellerPayoutsReady(
  seller:
    | Pick<
        ConnectSellerRow,
        | "chargesEnabled"
        | "detailsSubmitted"
        | "disabledReason"
        | "payoutsEnabled"
        | "requirementsDue"
      >
    | null
    | undefined
): boolean {
  if (!seller) {
    return false;
  }
  return (
    seller.payoutsEnabled &&
    seller.detailsSubmitted &&
    !seller.disabledReason &&
    parseRequirementsList(seller.requirementsDue).length === 0
  );
}

function blockedReasonForSeller(seller: ConnectSellerRow | null): string {
  if (!seller) {
    return "Seller has not started payout onboarding";
  }
  if (seller.disabledReason) {
    return `Seller account disabled: ${seller.disabledReason}`;
  }
  if (seller.onboardingStatus === "pending") {
    return "Seller onboarding incomplete";
  }
  if (parseRequirementsList(seller.requirementsDue).length > 0) {
    return "Seller has outstanding Stripe requirements";
  }
  if (!seller.payoutsEnabled) {
    return "Seller payouts capability is not enabled";
  }
  return "Seller onboarding incomplete";
}

async function promoteBlockedPayouts(
  db: AppDb,
  seller: ConnectSellerRow
): Promise<number> {
  if (!sellerPayoutsReady(seller)) {
    return 0;
  }
  const promoted = await db
    .update(connectPayouts)
    .set({
      status: "eligible",
      statusReason: "Seller onboarding complete — eligible for payout",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(connectPayouts.sellerEmail, seller.email),
        eq(connectPayouts.status, "blocked"),
        sql`${connectPayouts.amountCents} > 0`
      )
    )
    .returning({ id: connectPayouts.id });
  return promoted.length;
}

async function applyAccountStateToSellerRow(
  db: AppDb,
  sellerId: string,
  state: StripeAccountState
): Promise<ConnectSellerRow | null> {
  await db
    .update(connectSellers)
    .set({
      chargesEnabled: state.chargesEnabled,
      detailsSubmitted: state.detailsSubmitted,
      disabledReason: state.disabledReason,
      lastSyncedAt: new Date(),
      onboardingStatus: state.onboardingStatus,
      payoutsEnabled: state.payoutsEnabled,
      requirementsDue: JSON.stringify(state.requirementsDue),
      updatedAt: new Date(),
    })
    .where(eq(connectSellers.id, sellerId));
  const updated = await db.query.connectSellers.findFirst({
    where: eq(connectSellers.id, sellerId),
  });
  if (updated) {
    await promoteBlockedPayouts(db, updated);
  }
  return updated ?? null;
}

function payoutReasonFor(
  ready: boolean,
  email: string | null,
  seller: ConnectSellerRow | null | undefined
) {
  if (ready) {
    return "Eligible — awaiting admin payout";
  }
  if (!email) {
    return "No seller email on file";
  }
  return blockedReasonForSeller(seller ?? null);
}

export async function findSellerForPayout(
  db: AppDb,
  payout: { sellerEmail: string | null; sellerId: string | null }
) {
  if (payout.sellerId) {
    return db.query.connectSellers.findFirst({
      where: eq(connectSellers.id, payout.sellerId),
    });
  }
  if (payout.sellerEmail) {
    return db.query.connectSellers.findFirst({
      where: eq(connectSellers.email, payout.sellerEmail),
    });
  }
  return null;
}

/** Insert or update the seller tied to a Stripe connected account. */
export async function upsertSellerFromStripeAccount(
  db: AppDb,
  input: {
    account: StripeConnectAccount;
    email: string;
    name: string;
  }
): Promise<ConnectSellerRow> {
  const email = normalizeSellerEmail(input.email) ?? input.email;
  const state = mapStripeAccountState(input.account);
  const existing =
    (await db.query.connectSellers.findFirst({
      where: eq(connectSellers.stripeAccountId, input.account.id),
    })) ??
    (await db.query.connectSellers.findFirst({
      where: eq(connectSellers.email, email),
    }));
  let sellerId: string;
  if (existing) {
    sellerId = existing.id;
    await db
      .update(connectSellers)
      .set({
        chargesEnabled: state.chargesEnabled,
        detailsSubmitted: state.detailsSubmitted,
        disabledReason: state.disabledReason,
        email,
        lastSyncedAt: new Date(),
        name: input.name || existing.name,
        onboardingStatus: state.onboardingStatus,
        payoutsEnabled: state.payoutsEnabled,
        requirementsDue: JSON.stringify(state.requirementsDue),
        stripeAccountId: input.account.id,
        updatedAt: new Date(),
      })
      .where(eq(connectSellers.id, existing.id));
  } else {
    sellerId = crypto.randomUUID();
    await db.insert(connectSellers).values({
      chargesEnabled: state.chargesEnabled,
      detailsSubmitted: state.detailsSubmitted,
      disabledReason: state.disabledReason,
      email,
      id: sellerId,
      lastSyncedAt: new Date(),
      name: input.name || email,
      onboardingStatus: state.onboardingStatus,
      payoutsEnabled: state.payoutsEnabled,
      requirementsDue: JSON.stringify(state.requirementsDue),
      stripeAccountId: input.account.id,
    });
  }
  const seller = await db.query.connectSellers.findFirst({
    where: eq(connectSellers.id, sellerId),
  });
  if (!seller) {
    throw new Error("Seller record could not be saved");
  }
  await promoteBlockedPayouts(db, seller);
  return seller;
}

/** Sync a seller from an `account.updated` webhook payload. */
export async function syncSellerAccountFromStripe(
  db: AppDb,
  account: StripeConnectAccount
): Promise<ConnectSellerRow | null> {
  if (!account?.id) {
    return null;
  }
  const existing = await db.query.connectSellers.findFirst({
    where: eq(connectSellers.stripeAccountId, account.id),
  });
  if (!existing) {
    return null;
  }
  return applyAccountStateToSellerRow(
    db,
    existing.id,
    mapStripeAccountState(account)
  );
}

export interface ConsignmentPayoutItem {
  commissionPercent: number | null;
  id: string;
  listingPrice?: number | null;
  ownershipMode: "consignment" | "outright" | "store_stock";
  payoutTiming: string | null;
  sellerEmail: string | null;
  sellerName: string;
  termsStatus: "unset" | "agreed" | "not_required";
}

/**
 * Record a single payout obligation for a sold consignment item. Deduped by
 * `sourceKey` so repeated payment webhooks or admin refreshes never duplicate
 * a seller payout.
 */
export interface PreparedConsignmentPayout {
  existing: ConnectPayoutRow | null;
  value: typeof connectPayouts.$inferInsert | null;
}

/**
 * Compute a consignment payout obligation (or find the existing deduped row)
 * without writing it, so callers can include the insert in an atomic batch.
 */
export async function prepareConsignmentPayout(
  db: AppDb,
  input: {
    item: ConsignmentPayoutItem;
    orderId?: string | null;
    saleAmount: number;
    source: "online_order" | "in_store_sale";
  }
): Promise<PreparedConsignmentPayout> {
  const { item } = input;
  if (item.ownershipMode !== "consignment" || item.termsStatus !== "agreed") {
    return { existing: null, value: null };
  }
  const preview = previewConsignmentSplit({
    commissionPercent: item.commissionPercent,
    payoutTiming: item.payoutTiming,
    salePrice: input.saleAmount,
  });
  if (
    !preview.eligible ||
    preview.sellerPayout === null ||
    preview.sellerPayout <= 0
  ) {
    return { existing: null, value: null };
  }
  if (input.source === "online_order" && !input.orderId) {
    throw new Error("Online consignment payouts require an order id");
  }
  const sourceKey =
    input.source === "online_order"
      ? `consignment:${item.id}:order:${input.orderId}`
      : `consignment:${item.id}:in_store`;
  const sellerCents = Math.round(preview.sellerPayout * 100);
  const commissionCents = Math.round((preview.storeCommission ?? 0) * 100);
  if (sellerCents <= 0) {
    return { existing: null, value: null };
  }
  const saleAmountCents = Math.round(input.saleAmount * 100);
  const existing = await db.query.connectPayouts.findFirst({
    where: eq(connectPayouts.sourceKey, sourceKey),
  });
  if (existing) {
    if (existing.saleAmountCents !== saleAmountCents) {
      throw new Error(
        "A payout obligation already exists for this sale with a different amount. Reconcile the existing payout before retrying."
      );
    }
    return { existing, value: null };
  }
  const email = normalizeSellerEmail(item.sellerEmail);
  const seller = email
    ? await db.query.connectSellers.findFirst({
        where: eq(connectSellers.email, email),
      })
    : undefined;
  const ready = sellerPayoutsReady(seller);
  const id = crypto.randomUUID();
  return {
    existing: null,
    value: {
      amountCents: sellerCents,
      commissionAmountCents: commissionCents,
      consignmentItemId: item.id,
      id,
      idempotencyKey: `payout-${id}`,
      orderId: input.orderId ?? null,
      originalAmountCents: sellerCents,
      originalCommissionCents: commissionCents,
      saleAmountCents,
      sellerEmail: email,
      sellerId: seller?.id ?? null,
      sellerName: item.sellerName,
      source: input.source,
      sourceKey,
      status: ready ? "eligible" : "blocked",
      statusReason: payoutReasonFor(ready, email, seller),
    },
  };
}

export async function recordConsignmentPayout(
  db: AppDb,
  input: {
    item: ConsignmentPayoutItem;
    orderId?: string | null;
    saleAmount: number;
    source: "online_order" | "in_store_sale";
  }
): Promise<ConnectPayoutRow | null> {
  const plan = await prepareConsignmentPayout(db, input);
  if (plan.existing) {
    return plan.existing;
  }
  if (!plan.value) {
    return null;
  }
  const inserted = await db
    .insert(connectPayouts)
    .values(plan.value)
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) {
    return inserted[0];
  }
  return (
    (await db.query.connectPayouts.findFirst({
      where: eq(connectPayouts.sourceKey, plan.value.sourceKey),
    })) ?? null
  );
}

/** Create payout obligations for every consignment item in a paid order. */
export async function recordConsignmentPayoutsForOrderPaid(
  db: AppDb,
  order: { id: string }
): Promise<ConnectPayoutRow[]> {
  const items = await db.query.orderItems.findMany({
    where: eq(orderItems.orderId, order.id),
  });
  if (items.length === 0) {
    return [];
  }
  const productIds = [...new Set(items.map((item) => item.productId))];
  const linked = await db.query.consignmentItems.findMany({
    where: inArray(consignmentItems.productId, productIds),
  });
  const saleByProduct = new Map<string, number>();
  for (const item of items) {
    const lineTotal =
      item.price > 0 ? item.price * Math.max(1, item.quantity) : 0;
    saleByProduct.set(
      item.productId,
      (saleByProduct.get(item.productId) ?? 0) + lineTotal
    );
  }
  const created: ConnectPayoutRow[] = [];
  for (const consignmentItem of linked) {
    if (
      consignmentItem.soldOrderId !== order.id &&
      consignmentItem.status !== "sold_online"
    ) {
      continue;
    }
    if (!consignmentItem.productId) {
      continue;
    }
    if (
      consignmentItem.soldOrderId &&
      consignmentItem.soldOrderId !== order.id
    ) {
      continue;
    }
    if (!saleByProduct.has(consignmentItem.productId)) {
      continue;
    }
    const lineTotal = saleByProduct.get(consignmentItem.productId) ?? 0;
    const saleAmount =
      lineTotal > 0 ? lineTotal : (consignmentItem.listingPrice ?? 0);
    // oxlint-disable-next-line no-await-in-loop -- sequential ledger writes per item
    const payout = await recordConsignmentPayout(db, {
      item: consignmentItem,
      orderId: order.id,
      saleAmount,
      source: "online_order",
    });
    if (payout) {
      created.push(payout);
    }
  }
  return created;
}

export async function recordConsignmentPayoutForInStoreSale(
  db: AppDb,
  input: { item: ConsignmentPayoutItem; saleAmount: number }
): Promise<ConnectPayoutRow | null> {
  return recordConsignmentPayout(db, {
    item: input.item,
    saleAmount: input.saleAmount,
    source: "in_store_sale",
  });
}

/**
 * Recompute seller payout obligations after order refunds. Unpaid obligations
 * shrink proportionally and reverse on a full refund. Obligations already sent
 * (processing/paid) are flagged for manual recovery instead of silently
 * creating a second transfer.
 */
export async function applyRefundToSellerPayouts(
  db: AppDb,
  orderId: string
): Promise<number> {
  const order = await db.query.orders.findFirst({
    where: eq(orders.id, orderId),
  });
  if (!order) {
    return 0;
  }
  const payouts = await db.query.connectPayouts.findMany({
    where: eq(connectPayouts.orderId, orderId),
  });
  if (payouts.length === 0) {
    return 0;
  }
  const orderTotalCents = Math.max(0, Math.round(order.total * 100));
  const consignmentBasisCents = payouts.reduce(
    (sum, payout) => sum + Math.max(0, payout.saleAmountCents),
    0
  );
  const maxRefundableCents =
    orderTotalCents > 0 ? orderTotalCents : consignmentBasisCents;
  const refundedCents = Math.min(
    maxRefundableCents,
    Math.max(0, Math.round(order.refundedAmount * 100))
  );
  const fullyRefunded =
    maxRefundableCents > 0 && refundedCents >= maxRefundableCents;
  // Refunds apply to the whole order (which can include shipping, tax and
  // non-consignment items). Allocate the non-consignment share first so those
  // refunds do not shrink a seller's consignment payout.
  const nonConsignmentCents = Math.max(
    0,
    orderTotalCents - consignmentBasisCents
  );
  const consignmentRefundedCents = Math.max(
    0,
    refundedCents - nonConsignmentCents
  );
  let remainingFraction = 0;
  if (!fullyRefunded && consignmentBasisCents > 0) {
    remainingFraction = Math.min(
      1,
      Math.max(
        0,
        (consignmentBasisCents - consignmentRefundedCents) /
          consignmentBasisCents
      )
    );
  }
  let changedCount = 0;
  for (const payout of payouts) {
    if (payout.status === "paid" || payout.status === "processing") {
      if (remainingFraction <= 0) {
        // oxlint-disable-next-line no-await-in-loop -- sequential ledger updates
        await db
          .update(connectPayouts)
          .set({
            status: "reversed",
            statusReason: "Refund after payout — manual recovery required",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(connectPayouts.id, payout.id),
              inArray(connectPayouts.status, ["paid", "processing"])
            )
          );
        changedCount += 1;
      } else if (remainingFraction > 0 && remainingFraction < 1) {
        // oxlint-disable-next-line no-await-in-loop -- sequential ledger updates
        await db
          .update(connectPayouts)
          .set({
            statusReason:
              payout.status === "processing"
                ? "Partial refund while transfer processing — manual review"
                : "Partial refund after payout — manual review",
            updatedAt: new Date(),
          })
          .where(eq(connectPayouts.id, payout.id));
        changedCount += 1;
      }
      continue;
    }
    if (payout.status === "reversed") {
      continue;
    }
    const newAmount = Math.round(
      payout.originalAmountCents * remainingFraction
    );
    const newCommission = Math.round(
      payout.originalCommissionCents * remainingFraction
    );
    const newRefunded = payout.originalAmountCents - newAmount;
    if (remainingFraction <= 0 || newAmount <= 0) {
      // oxlint-disable-next-line no-await-in-loop -- sequential ledger updates
      await db
        .update(connectPayouts)
        .set({
          amountCents: 0,
          commissionAmountCents: 0,
          refundedCents: payout.originalAmountCents,
          status: "reversed",
          statusReason: "Order fully refunded",
          updatedAt: new Date(),
        })
        .where(eq(connectPayouts.id, payout.id));
      changedCount += 1;
      continue;
    }
    if (
      newAmount !== payout.amountCents ||
      newRefunded !== payout.refundedCents
    ) {
      // oxlint-disable-next-line no-await-in-loop -- sequential ledger updates
      await db
        .update(connectPayouts)
        .set({
          amountCents: newAmount,
          commissionAmountCents: newCommission,
          refundedCents: newRefunded,
          statusReason:
            payout.status === "blocked"
              ? payout.statusReason
              : "Adjusted for order refund",
          updatedAt: new Date(),
        })
        .where(eq(connectPayouts.id, payout.id));
      changedCount += 1;
    }
  }
  return changedCount;
}

async function findPayoutForTransfer(
  db: AppDb,
  transfer: StripeTransfer
): Promise<ConnectPayoutRow | null> {
  if (!transfer?.id) {
    return null;
  }
  const byTransfer = await db.query.connectPayouts.findFirst({
    where: eq(connectPayouts.stripeTransferId, transfer.id),
  });
  if (byTransfer) {
    return byTransfer;
  }
  const metadataPayoutId = transfer.metadata?.payoutId;
  if (!metadataPayoutId) {
    return null;
  }
  const candidate = await db.query.connectPayouts.findFirst({
    where: eq(connectPayouts.id, metadataPayoutId),
  });
  if (!candidate) {
    return null;
  }
  if (
    candidate.stripeTransferId !== null &&
    candidate.stripeTransferId !== transfer.id
  ) {
    return null;
  }
  return candidate;
}

/** Sync a payout row from a `transfer.*` webhook payload. */
export async function syncTransferPayoutFromStripe(
  db: AppDb,
  transfer: StripeTransfer,
  eventType: string
): Promise<ConnectPayoutRow | null> {
  const payout = await findPayoutForTransfer(db, transfer);
  if (!payout) {
    return null;
  }
  const amountReversed =
    typeof transfer.amount_reversed === "number" ? transfer.amount_reversed : 0;
  const reversed =
    eventType === "transfer.reversed" ||
    transfer.reversed === true ||
    (amountReversed > 0 && amountReversed >= payout.amountCents);
  if (reversed) {
    if (payout.status === "reversed") {
      return payout;
    }
    await db
      .update(connectPayouts)
      .set({
        status: "reversed",
        statusReason: "Stripe transfer reversed",
        stripeTransferId: transfer.id,
        updatedAt: new Date(),
      })
      .where(eq(connectPayouts.id, payout.id));
  } else if (
    payout.status === "eligible" ||
    payout.status === "processing" ||
    payout.status === "failed"
  ) {
    await db
      .update(connectPayouts)
      .set({
        lastError: null,
        paidAt: payout.paidAt ?? new Date(),
        status: "paid",
        // Preserve a concurrent manual-review marker added while the transfer
        // was in flight so refund discrepancies stay visible.
        statusReason: sql`CASE WHEN lower(COALESCE(${connectPayouts.statusReason}, '')) LIKE ${`%${CONNECT_MANUAL_REVIEW_MARKER}%`} THEN ${connectPayouts.statusReason} ELSE 'Paid in Stripe test mode' END`,
        stripeTransferId: transfer.id,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(connectPayouts.id, payout.id),
          inArray(connectPayouts.status, ["eligible", "processing", "failed"])
        )
      );
  }
  return (
    (await db.query.connectPayouts.findFirst({
      where: eq(connectPayouts.id, payout.id),
    })) ?? payout
  );
}
