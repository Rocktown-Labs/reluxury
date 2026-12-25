import { relations, sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  index,
  real,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import { user } from "./auth";

export const categories = sqliteTable("categories", {
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .notNull(),
  description: text("description"),
  id: text("id").primaryKey(),
  imageUrl: text("image_url"),
  isActive: integer("is_active", { mode: "boolean" }).default(true).notNull(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  sortOrder: integer("sort_order").default(0).notNull(),
});

export const categoriesRelations = relations(categories, ({ many }) => ({
  products: many(products),
}));

export const products = sqliteTable(
  "products",
  {
    brand: text("brand"),
    categoryId: text("category_id").references(() => categories.id, {
      onDelete: "set null",
    }),
    colors: text("colors"),
    compareAtPrice: real("compare_at_price"),
    condition: text("condition", {
      enum: ["new", "like_new", "excellent", "good", "fair"],
    })
      .default("good")
      .notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    description: text("description"),
    featured: integer("featured", { mode: "boolean" }).default(false).notNull(),
    gender: text("gender", { enum: ["women", "men", "unisex"] })
      .default("women")
      .notNull(),
    id: text("id").primaryKey(),
    isActive: integer("is_active", { mode: "boolean" }).default(true).notNull(),
    material: text("material"),
    metaDescription: text("meta_description"),
    metaTitle: text("meta_title"),
    price: real("price").notNull(),
    quantity: integer("quantity").default(1).notNull(),
    salePrice: real("sale_price"),
    sizeGuide: text("size_guide"),
    sizes: text("sizes"),
    sku: text("sku"),
    slug: text("slug").notNull().unique(),
    tags: text("tags"),
    title: text("title").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    weight: real("weight"),
  },
  (table) => [
    index("products_category_idx").on(table.categoryId),
    index("products_featured_idx").on(table.featured),
    index("products_active_idx").on(table.isActive),
    index("products_gender_idx").on(table.gender),
    index("products_brand_idx").on(table.brand),
  ]
);

export const productsRelations = relations(products, ({ one, many }) => ({
  category: one(categories, {
    fields: [products.categoryId],
    references: [categories.id],
  }),
  images: many(productImages),
  orderItems: many(orderItems),
}));

export const productImages = sqliteTable(
  "product_images",
  {
    alt: text("alt"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    id: text("id").primaryKey(),
    isPrimary: integer("is_primary", { mode: "boolean" })
      .default(false)
      .notNull(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").default(0).notNull(),
    url: text("url").notNull(),
  },
  (table) => [index("product_images_product_idx").on(table.productId)]
);

export const productImagesRelations = relations(productImages, ({ one }) => ({
  product: one(products, {
    fields: [productImages.productId],
    references: [products.id],
  }),
}));

export const orders = sqliteTable(
  "orders",
  {
    adminNotes: text("admin_notes"),
    // Set when the order is a one-time workshop bundle purchase. Plain text
    // (no FK) so deleting a bundle never touches historical orders.
    bundleId: text("bundle_id"),
    carrier: text("carrier"),
    claimedBy: text("claimed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    claimedByName: text("claimed_by_name"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    deliveryMethod: text("delivery_method", { enum: ["pickup", "shipping"] })
      .default("pickup")
      .notNull(),
    email: text("email").notNull(),
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    notes: text("notes"),
    orderNumber: text("order_number").notNull().unique(),
    paidAt: integer("paid_at", { mode: "timestamp_ms" }),
    paymentFailureReason: text("payment_failure_reason"),
    paymentStatus: text("payment_status", {
      enum: [
        "unpaid",
        "paid",
        "partially_refunded",
        "refunded",
        "failed",
        "cancelled",
      ],
    })
      .default("unpaid")
      .notNull(),
    phone: text("phone"),
    refundedAmount: real("refunded_amount").default(0).notNull(),
    reservationStatus: text("reservation_status", {
      enum: ["reserved", "committed", "released"],
    })
      .default("reserved")
      .notNull(),
    shippingAddress: text("shipping_address"),
    shippingCost: real("shipping_cost").default(0).notNull(),
    shippingLabelUrl: text("shipping_label_url"),
    shippoShipmentId: text("shippo_shipment_id"),
    shippoTransactionId: text("shippo_transaction_id"),
    status: text("status", {
      enum: [
        "pending",
        "confirmed",
        "preparing",
        "ready_for_pickup",
        "shipped",
        "completed",
        "cancelled",
      ],
    })
      .default("pending")
      .notNull(),
    stripeCheckoutExpiresAt: integer("stripe_checkout_expires_at", {
      mode: "timestamp_ms",
    }),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripeCheckoutUrl: text("stripe_checkout_url"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeRefundId: text("stripe_refund_id"),
    subtotal: real("subtotal").notNull(),
    tax: real("tax").default(0).notNull(),
    total: real("total").notNull(),
    trackingNumber: text("tracking_number"),
    trackingStatus: text("tracking_status"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    index("orders_user_idx").on(table.userId),
    index("orders_status_idx").on(table.status),
    index("orders_payment_status_idx").on(table.paymentStatus),
    uniqueIndex("orders_stripe_checkout_session_idx").on(
      table.stripeCheckoutSessionId
    ),
  ]
);

export const ordersRelations = relations(orders, ({ one, many }) => ({
  items: many(orderItems),
  refunds: many(orderRefunds),
  user: one(user, {
    fields: [orders.userId],
    references: [user.id],
  }),
}));

export const orderRefunds = sqliteTable(
  "order_refunds",
  {
    amountCents: integer("amount_cents").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    id: text("id").primaryKey(),
    lastError: text("last_error"),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    refundKey: text("refund_key").notNull(),
    status: text("status", {
      enum: ["pending", "succeeded", "failed"],
    })
      .default("pending")
      .notNull(),
    stripeRefundId: text("stripe_refund_id"),
    stripeStatus: text("stripe_status"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("order_refunds_order_idx").on(table.orderId),
    uniqueIndex("order_refunds_order_refund_key_idx").on(
      table.orderId,
      table.refundKey
    ),
    uniqueIndex("order_refunds_stripe_refund_idx").on(table.stripeRefundId),
  ]
);

export const orderRefundsRelations = relations(orderRefunds, ({ one }) => ({
  order: one(orders, {
    fields: [orderRefunds.orderId],
    references: [orders.id],
  }),
}));

export const orderItems = sqliteTable(
  "order_items",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    id: text("id").primaryKey(),
    imageUrl: text("image_url"),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    price: real("price").notNull(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "restrict" }),
    quantity: integer("quantity").notNull(),
    size: text("size"),
    title: text("title").notNull(),
  },
  (table) => [index("order_items_order_idx").on(table.orderId)]
);

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, {
    fields: [orderItems.orderId],
    references: [orders.id],
  }),
  product: one(products, {
    fields: [orderItems.productId],
    references: [products.id],
  }),
}));

export const cartItems = sqliteTable(
  "cart_items",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    id: text("id").primaryKey(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    quantity: integer("quantity").notNull(),
    size: text("size"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("cart_items_user_idx").on(table.userId),
    index("cart_items_product_idx").on(table.productId),
    // SQLite treats NULL sizes as distinct in unique indexes, so coalesce the
    // nullable size to keep one row per (user, product, variant).
    uniqueIndex("cart_items_user_product_size_unique").on(
      table.userId,
      table.productId,
      sql`coalesce(${table.size}, '')`
    ),
  ]
);

export const cartItemsRelations = relations(cartItems, ({ one }) => ({
  product: one(products, {
    fields: [cartItems.productId],
    references: [products.id],
  }),
  user: one(user, {
    fields: [cartItems.userId],
    references: [user.id],
  }),
}));

export const cartMerges = sqliteTable(
  "cart_merges",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    id: text("id").primaryKey(),
    mergeToken: text("merge_token").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("cart_merges_user_token_unique").on(
      table.userId,
      table.mergeToken
    ),
  ]
);

export const events = sqliteTable(
  "events",
  {
    assignedUserId: text("assigned_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    capacity: integer("capacity"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    description: text("description"),
    endDate: integer("end_date", { mode: "timestamp_ms" }),
    id: text("id").primaryKey(),
    imageUrl: text("image_url"),
    instructor: text("instructor"),
    isActive: integer("is_active", { mode: "boolean" }).default(true).notNull(),
    location: text("location"),
    price: real("price").default(0).notNull(),
    slug: text("slug").notNull().unique(),
    startDate: integer("start_date", { mode: "timestamp_ms" }).notNull(),
    title: text("title").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("events_active_idx").on(table.isActive),
    index("events_date_idx").on(table.startDate),
    index("events_assigned_idx").on(table.assignedUserId),
  ]
);

export const eventsRelations = relations(events, ({ many, one }) => ({
  assignee: one(user, {
    fields: [events.assignedUserId],
    references: [user.id],
  }),
  registrations: many(eventRegistrations),
}));

export const eventRegistrations = sqliteTable(
  "event_registrations",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    id: text("id").primaryKey(),
    notes: text("notes"),
    orderId: text("order_id").references(() => orders.id, {
      onDelete: "cascade",
    }),
    paymentStatus: text("payment_status", {
      enum: ["pending", "paid", "refunded", "waived", "failed"],
    })
      .default("pending")
      .notNull(),
    seats: integer("seats").notNull().default(1),
    status: text("status", {
      enum: [
        "pending_payment",
        "registered",
        "attended",
        "cancelled",
        "no_show",
      ],
    })
      .default("registered")
      .notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("event_registrations_event_idx").on(table.eventId),
    index("event_registrations_user_idx").on(table.userId),
    index("event_registrations_order_idx").on(table.orderId),
  ]
);

export const eventRegistrationsRelations = relations(
  eventRegistrations,
  ({ one }) => ({
    event: one(events, {
      fields: [eventRegistrations.eventId],
      references: [events.id],
    }),
    user: one(user, {
      fields: [eventRegistrations.userId],
      references: [user.id],
    }),
  })
);

export const alterationBookings = sqliteTable(
  "alteration_bookings",
  {
    adminNotes: text("admin_notes"),
    assignedUserId: text("assigned_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    assignedUserName: text("assigned_user_name"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    id: text("id").primaryKey(),
    imageUrls: text("image_urls"),
    itemDescription: text("item_description").notNull(),
    notes: text("notes"),
    preferredDate: integer("preferred_date", {
      mode: "timestamp_ms",
    }).notNull(),
    preferredTime: text("preferred_time"),
    price: real("price"),
    serviceType: text("service_type").notNull(),
    status: text("status", {
      enum: ["pending", "approved", "in_progress", "completed", "cancelled"],
    })
      .default("pending")
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("alteration_bookings_user_idx").on(table.userId),
    index("alteration_bookings_status_idx").on(table.status),
    index("alteration_bookings_assigned_idx").on(table.assignedUserId),
  ]
);

export const alterationBookingsRelations = relations(
  alterationBookings,
  ({ one }) => ({
    assignee: one(user, {
      fields: [alterationBookings.assignedUserId],
      references: [user.id],
      relationName: "alterationAssignee",
    }),
    user: one(user, {
      fields: [alterationBookings.userId],
      references: [user.id],
      relationName: "alterationCustomer",
    }),
  })
);

export const promotions = sqliteTable("promotions", {
  buttonLink: text("button_link"),
  buttonText: text("button_text"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .notNull(),
  description: text("description"),
  displayLocation: text("display_location", {
    enum: ["homepage", "shop", "both"],
  })
    .default("both")
    .notNull(),
  endDate: integer("end_date", { mode: "timestamp_ms" }),
  id: text("id").primaryKey(),
  imageUrl: text("image_url"),
  isActive: integer("is_active", { mode: "boolean" }).default(true).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  startDate: integer("start_date", { mode: "timestamp_ms" }),
  subtitle: text("subtitle"),
  title: text("title").notNull(),
});

export const storeSettings = sqliteTable("store_settings", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  value: text("value").notNull(),
});

export const storeRelations = relations(storeSettings, () => ({}));

export const paymentWebhookEvents = sqliteTable("payment_webhook_events", {
  id: text("id").primaryKey(),
  liveMode: integer("live_mode", { mode: "boolean" }).default(false).notNull(),
  processedAt: integer("processed_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .notNull(),
  type: text("type").notNull(),
});

export const notificationOutbox = sqliteTable(
  "notification_outbox",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    html: text("html").notNull(),
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, {
        onDelete: "cascade",
      }),
    recipient: text("recipient").notNull(),
    status: text("status").default("captured").notNull(),
    subject: text("subject").notNull(),
  },
  (table) => [
    index("notification_outbox_order_idx").on(table.orderId),
    uniqueIndex("notification_outbox_order_dedupe_idx").on(
      table.orderId,
      table.dedupeKey
    ),
  ]
);

// ── Workshop bundles & monthly credit memberships ─────────────────────────

export const workshopBundles = sqliteTable("workshop_bundles", {
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .notNull(),
  id: text("id").primaryKey(),
  isActive: integer("is_active", { mode: "boolean" }).default(true).notNull(),
  price: real("price").notNull(),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
});

export const workshopBundlesRelations = relations(
  workshopBundles,
  ({ many }) => ({
    items: many(workshopBundleItems),
  })
);

export const workshopBundleItems = sqliteTable(
  "workshop_bundle_items",
  {
    bundleId: text("bundle_id")
      .notNull()
      .references(() => workshopBundles.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").default(0).notNull(),
  },
  (table) => [
    uniqueIndex("workshop_bundle_items_pk").on(table.bundleId, table.eventId),
    index("workshop_bundle_items_event_idx").on(table.eventId),
  ]
);

export const workshopBundleItemsRelations = relations(
  workshopBundleItems,
  ({ one }) => ({
    bundle: one(workshopBundles, {
      fields: [workshopBundleItems.bundleId],
      references: [workshopBundles.id],
    }),
    event: one(events, {
      fields: [workshopBundleItems.eventId],
      references: [events.id],
    }),
  })
);

export const membershipPlans = sqliteTable("membership_plans", {
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .notNull(),
  creditsPerMonth: integer("credits_per_month").notNull(),
  featured: integer("featured", { mode: "boolean" }).default(false).notNull(),
  id: text("id").primaryKey(),
  isActive: integer("is_active", { mode: "boolean" }).default(true).notNull(),
  monthlyPriceCents: integer("monthly_price_cents").notNull(),
  name: text("name").notNull(),
  // JSON array of perk keys: "fabric", "open_studio", "priority".
  perksJson: text("perks_json").default("[]").notNull(),
  slug: text("slug").notNull().unique(),
  stripePriceId: text("stripe_price_id"),
  stripeProductId: text("stripe_product_id"),
});

export const memberSubscriptions = sqliteTable(
  "member_subscriptions",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    currentPeriodEnd: integer("current_period_end", { mode: "timestamp_ms" }),
    currentPeriodStart: integer("current_period_start", {
      mode: "timestamp_ms",
    }),
    id: text("id").primaryKey(),
    planId: text("plan_id").references(() => membershipPlans.id, {
      onDelete: "set null",
    }),
    status: text("status").default("incomplete").notNull(),
    stripeSubscriptionId: text("stripe_subscription_id").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("member_subscriptions_user_idx").on(table.userId)]
);

export const memberSubscriptionsRelations = relations(
  memberSubscriptions,
  ({ one }) => ({
    plan: one(membershipPlans, {
      fields: [memberSubscriptions.planId],
      references: [membershipPlans.id],
    }),
  })
);

export const membershipCreditLedger = sqliteTable(
  "membership_credit_ledger",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    delta: integer("delta").notNull(),
    eventRegistrationId: text("event_registration_id").references(
      () => eventRegistrations.id,
      { onDelete: "set null" }
    ),
    id: text("id").primaryKey(),
    stripeInvoiceId: text("stripe_invoice_id"),
    subscriptionId: text("subscription_id").references(
      () => memberSubscriptions.id,
      { onDelete: "set null" }
    ),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("membership_credit_ledger_user_idx").on(table.userId),
    uniqueIndex("membership_credit_ledger_invoice_idx").on(
      table.stripeInvoiceId
    ),
  ]
);
