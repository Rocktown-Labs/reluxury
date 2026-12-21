import { relations, sql } from "drizzle-orm";
import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import { user } from "./auth";
import { intakeSubmissions } from "./staff";
import { orders, products } from "./store";

const createdAtColumn = integer("created_at", { mode: "timestamp_ms" })
  .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
  .notNull();

/**
 * Store-wide consignment defaults. Both commission and payout timing start
 * unset (NULL) so the owner can choose them later; agreed terms are snapshotted
 * per item and never rewritten when these defaults change.
 */
export const consignmentSettings = sqliteTable("consignment_settings", {
  commissionPercent: real("commission_percent"),
  id: text("id").primaryKey(),
  payoutTiming: text("payout_timing"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  updatedBy: text("updated_by").references(() => user.id, {
    onDelete: "set null",
  }),
});

export const consignmentItems = sqliteTable(
  "consignment_items",
  {
    brand: text("brand"),
    category: text("category"),
    commissionPercent: real("commission_percent"),
    condition: text("condition"),
    createdAt: createdAtColumn,
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    description: text("description"),
    id: text("id").primaryKey(),
    inStoreSaleAt: integer("in_store_sale_at", { mode: "timestamp_ms" }),
    inStoreSaleBy: text("in_store_sale_by").references(() => user.id, {
      onDelete: "set null",
    }),
    inStoreSaleNote: text("in_store_sale_note"),
    inStoreSalePrice: real("in_store_sale_price"),
    intakeSubmissionId: text("intake_submission_id").references(
      () => intakeSubmissions.id,
      { onDelete: "set null" }
    ),
    listedAt: integer("listed_at", { mode: "timestamp_ms" }),
    listingPrice: real("listing_price"),
    notes: text("notes"),
    ownershipMode: text("ownership_mode", {
      enum: ["consignment", "outright", "store_stock"],
    })
      .default("consignment")
      .notNull(),
    payoutTiming: text("payout_timing"),
    photos: text("photos").default("[]").notNull(),
    productId: text("product_id").references(() => products.id, {
      onDelete: "set null",
    }),
    sellerEmail: text("seller_email"),
    sellerName: text("seller_name").notNull(),
    sellerPhone: text("seller_phone"),
    size: text("size"),
    soldOrderId: text("sold_order_id").references(() => orders.id, {
      onDelete: "set null",
    }),
    status: text("status", {
      enum: [
        "terms_pending",
        "ready_to_list",
        "listed",
        "sold_in_store",
        "sold_online",
        "returned",
        "withdrawn",
      ],
    })
      .default("terms_pending")
      .notNull(),
    termsAgreedAt: integer("terms_agreed_at", { mode: "timestamp_ms" }),
    termsAgreedBy: text("terms_agreed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    termsSnapshot: text("terms_snapshot"),
    termsStatus: text("terms_status", {
      enum: ["unset", "agreed", "not_required"],
    })
      .default("unset")
      .notNull(),
    title: text("title").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("consignment_items_product_idx").on(table.productId),
    index("consignment_items_intake_idx").on(table.intakeSubmissionId),
    index("consignment_items_status_idx").on(table.status),
    index("consignment_items_ownership_idx").on(table.ownershipMode),
  ]
);

/**
 * Append-only record of each agreed terms snapshot for an item. Later store
 * setting changes or edits never touch these rows.
 */
export const consignmentTermsSnapshots = sqliteTable(
  "consignment_terms_snapshots",
  {
    agreedAt: integer("agreed_at", { mode: "timestamp_ms" }).notNull(),
    agreedBy: text("agreed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    commissionPercent: real("commission_percent").notNull(),
    createdAt: createdAtColumn,
    id: text("id").primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => consignmentItems.id, { onDelete: "cascade" }),
    listingPrice: real("listing_price").notNull(),
    payoutTiming: text("payout_timing").notNull(),
    sellerPayout: real("seller_payout").notNull(),
    storeCommission: real("store_commission").notNull(),
  },
  (table) => [index("consignment_terms_snapshots_item_idx").on(table.itemId)]
);

/**
 * Staff quick intake started from a phone photo at the counter. It only needs
 * minimal seller contact and can link to (reuse) an existing mail-in/drop-off
 * intake submission instead of duplicating it.
 */
export const quickIntakeDrafts = sqliteTable(
  "quick_intake_drafts",
  {
    brand: text("brand"),
    category: text("category"),
    condition: text("condition"),
    consignmentItemId: text("consignment_item_id").references(
      () => consignmentItems.id,
      { onDelete: "set null" }
    ),
    createdAt: createdAtColumn,
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    description: text("description"),
    id: text("id").primaryKey(),
    intakeSubmissionId: text("intake_submission_id").references(
      () => intakeSubmissions.id,
      { onDelete: "set null" }
    ),
    notes: text("notes"),
    ownershipMode: text("ownership_mode", {
      enum: ["consignment", "outright", "store_stock"],
    })
      .default("consignment")
      .notNull(),
    photos: text("photos").default("[]").notNull(),
    sellerEmail: text("seller_email"),
    sellerName: text("seller_name").notNull(),
    sellerPhone: text("seller_phone"),
    size: text("size"),
    status: text("status", { enum: ["draft", "converted", "archived"] })
      .default("draft")
      .notNull(),
    title: text("title").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("quick_intake_drafts_intake_idx").on(table.intakeSubmissionId),
    index("quick_intake_drafts_status_idx").on(table.status),
  ]
);

export const consignmentItemsRelations = relations(
  consignmentItems,
  ({ one, many }) => ({
    intakeSubmission: one(intakeSubmissions, {
      fields: [consignmentItems.intakeSubmissionId],
      references: [intakeSubmissions.id],
    }),
    product: one(products, {
      fields: [consignmentItems.productId],
      references: [products.id],
    }),
    snapshots: many(consignmentTermsSnapshots),
  })
);

export const consignmentTermsSnapshotsRelations = relations(
  consignmentTermsSnapshots,
  ({ one }) => ({
    item: one(consignmentItems, {
      fields: [consignmentTermsSnapshots.itemId],
      references: [consignmentItems.id],
    }),
  })
);

export const quickIntakeDraftsRelations = relations(
  quickIntakeDrafts,
  ({ one }) => ({
    consignmentItem: one(consignmentItems, {
      fields: [quickIntakeDrafts.consignmentItemId],
      references: [consignmentItems.id],
    }),
    intakeSubmission: one(intakeSubmissions, {
      fields: [quickIntakeDrafts.intakeSubmissionId],
      references: [intakeSubmissions.id],
    }),
  })
);
