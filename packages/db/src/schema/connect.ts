import { relations, sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import { consignmentItems } from "./consignment";
import { orders } from "./store";

const createdAtColumn = integer("created_at", { mode: "timestamp_ms" })
  .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
  .notNull();

/**
 * Consignment sellers who can receive payouts through Stripe Connect.
 * Connect is test-mode only in this application; live payouts stay disabled.
 */
export const connectSellers = sqliteTable(
  "connect_sellers",
  {
    chargesEnabled: integer("charges_enabled", { mode: "boolean" })
      .default(false)
      .notNull(),
    createdAt: createdAtColumn,
    detailsSubmitted: integer("details_submitted", { mode: "boolean" })
      .default(false)
      .notNull(),
    disabledReason: text("disabled_reason"),
    email: text("email").notNull(),
    id: text("id").primaryKey(),
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
    name: text("name").notNull(),
    onboardingStatus: text("onboarding_status", {
      enum: ["not_started", "pending", "restricted", "enabled", "disabled"],
    })
      .default("not_started")
      .notNull(),
    payoutsEnabled: integer("payouts_enabled", { mode: "boolean" })
      .default(false)
      .notNull(),
    requirementsDue: text("requirements_due").default("[]").notNull(),
    stripeAccountId: text("stripe_account_id"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("connect_sellers_email_idx").on(table.email),
    uniqueIndex("connect_sellers_stripe_account_idx").on(table.stripeAccountId),
    index("connect_sellers_status_idx").on(table.onboardingStatus),
  ]
);

/**
 * Payout ledger for consignment sales. One row per sold consignment item
 * (source_key unique) so order webhooks, retries and admin refreshes never
 * create duplicate obligations. Refunds reduce or reverse the obligation.
 */
export const connectPayouts = sqliteTable(
  "connect_payouts",
  {
    amountCents: integer("amount_cents").default(0).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    commissionAmountCents: integer("commission_amount_cents")
      .default(0)
      .notNull(),
    consignmentItemId: text("consignment_item_id").references(
      () => consignmentItems.id,
      { onDelete: "set null" }
    ),
    createdAt: createdAtColumn,
    currency: text("currency").default("usd").notNull(),
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull(),
    lastError: text("last_error"),
    orderId: text("order_id").references(() => orders.id, {
      onDelete: "set null",
    }),
    originalAmountCents: integer("original_amount_cents").notNull(),
    originalCommissionCents: integer("original_commission_cents")
      .default(0)
      .notNull(),
    paidAt: integer("paid_at", { mode: "timestamp_ms" }),
    refundedCents: integer("refunded_cents").default(0).notNull(),
    saleAmountCents: integer("sale_amount_cents").notNull(),
    sellerEmail: text("seller_email"),
    sellerId: text("seller_id").references(() => connectSellers.id, {
      onDelete: "set null",
    }),
    sellerName: text("seller_name").notNull(),
    source: text("source", {
      enum: ["online_order", "in_store_sale"],
    }).notNull(),
    sourceKey: text("source_key").notNull(),
    status: text("status", {
      enum: ["blocked", "eligible", "processing", "paid", "failed", "reversed"],
    })
      .default("blocked")
      .notNull(),
    statusReason: text("status_reason"),
    stripeTransferId: text("stripe_transfer_id"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("connect_payouts_source_key_idx").on(table.sourceKey),
    uniqueIndex("connect_payouts_idempotency_key_idx").on(table.idempotencyKey),
    uniqueIndex("connect_payouts_stripe_transfer_idx").on(
      table.stripeTransferId
    ),
    index("connect_payouts_seller_email_idx").on(table.sellerEmail),
    index("connect_payouts_order_idx").on(table.orderId),
    index("connect_payouts_status_idx").on(table.status),
  ]
);

export const connectSellersRelations = relations(
  connectSellers,
  ({ many }) => ({
    payouts: many(connectPayouts),
  })
);

export const connectPayoutsRelations = relations(connectPayouts, ({ one }) => ({
  consignmentItem: one(consignmentItems, {
    fields: [connectPayouts.consignmentItemId],
    references: [consignmentItems.id],
  }),
  order: one(orders, {
    fields: [connectPayouts.orderId],
    references: [orders.id],
  }),
  seller: one(connectSellers, {
    fields: [connectPayouts.sellerId],
    references: [connectSellers.id],
  }),
}));
