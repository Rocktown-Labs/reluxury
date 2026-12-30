import { relations, sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  index,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import {
  orders,
  cartItems,
  eventRegistrations,
  alterationBookings,
} from "./store";

export const user = sqliteTable(
  "user",
  {
    banExpires: integer("ban_expires", { mode: "timestamp_ms" }),
    banReason: text("ban_reason"),
    banned: integer("banned", { mode: "boolean" }).default(false).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    email: text("email").notNull().unique(),
    emailVerified: integer("email_verified", { mode: "boolean" })
      .default(false)
      .notNull(),
    id: text("id").primaryKey(),
    image: text("image"),
    name: text("name").notNull(),
    phone: text("phone"),
    role: text("role", { enum: ["customer", "admin"] })
      .default("customer")
      .notNull(),
    stripeCustomerId: text("stripe_customer_id"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("user_stripe_customer_id_unique").on(table.stripeCustomerId),
  ]
);

export const session = sqliteTable(
  "session",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    ipAddress: text("ip_address"),
    token: text("token").notNull().unique(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_userId_idx").on(table.userId)]
);

export const account = sqliteTable(
  "account",
  {
    accessToken: text("access_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    accountId: text("account_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    id: text("id").primaryKey(),
    idToken: text("id_token"),
    password: text("password"),
    providerId: text("provider_id").notNull(),
    refreshToken: text("refresh_token"),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("account_userId_idx").on(table.userId)]
);

export const verification = sqliteTable(
  "verification",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    value: text("value").notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)]
);

export const mailCaptures = sqliteTable(
  "mail_captures",
  {
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    dedupeKey: text("dedupe_key"),
    error: text("error"),
    html: text("html").notNull(),
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    recipient: text("recipient").notNull(),
    status: text("status").default("captured").notNull(),
    subject: text("subject").notNull(),
  },
  (table) => [
    index("mail_captures_recipient_idx").on(table.recipient, table.createdAt),
    uniqueIndex("mail_captures_dedupe_idx").on(table.dedupeKey),
  ]
);

export const emailOtpCodes = sqliteTable(
  "email_otp_codes",
  {
    attempts: integer("attempts").default(0).notNull(),
    codeHash: text("code_hash").notNull(),
    consumedAt: integer("consumed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    email: text("email").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    requestIp: text("request_ip"),
  },
  (table) => [
    index("email_otp_codes_email_idx").on(table.email, table.createdAt),
    index("email_otp_codes_expires_idx").on(table.expiresAt),
  ]
);

export const emailOtpRateLimits = sqliteTable(
  "email_otp_rate_limits",
  {
    count: integer("count").default(0).notNull(),
    key: text("key").primaryKey(),
    windowStartedAt: integer("window_started_at", {
      mode: "timestamp_ms",
    }).notNull(),
  },
  (table) => [
    index("email_otp_rate_limits_window_started_at_idx").on(
      table.windowStartedAt
    ),
  ]
);

export const userRelations = relations(user, ({ many }) => ({
  accounts: many(account),
  alterationBookings: many(alterationBookings, {
    relationName: "alterationCustomer",
  }),
  assignedAlterationBookings: many(alterationBookings, {
    relationName: "alterationAssignee",
  }),
  cartItems: many(cartItems),
  eventRegistrations: many(eventRegistrations),
  orders: many(orders),
  sessions: many(session),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

// OAuth tables used by the Better Auth MCP plugin, which lets an owner
// connect an AI agent through a consent screen instead of a shared secret.
export const oauthApplication = sqliteTable(
  "oauth_application",
  {
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    disabled: integer("disabled", { mode: "boolean" }).default(false),
    icon: text("icon"),
    id: text("id").primaryKey(),
    metadata: text("metadata"),
    name: text("name").notNull(),
    redirectUrls: text("redirect_urls").notNull(),
    type: text("type").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("oauth_application_user_id_idx").on(table.userId)]
);

export const oauthAccessToken = sqliteTable(
  "oauth_access_token",
  {
    accessToken: text("access_token").notNull().unique(),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }).notNull(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthApplication.clientId, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    refreshToken: text("refresh_token").notNull().unique(),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }).notNull(),
    scopes: text("scopes").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("oauth_access_token_client_id_idx").on(table.clientId),
    index("oauth_access_token_user_id_idx").on(table.userId),
  ]
);

export const oauthConsent = sqliteTable(
  "oauth_consent",
  {
    clientId: text("client_id")
      .notNull()
      .references(() => oauthApplication.clientId, { onDelete: "cascade" }),
    consentGiven: integer("consent_given", { mode: "boolean" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    id: text("id").primaryKey(),
    scopes: text("scopes").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("oauth_consent_client_id_idx").on(table.clientId),
    index("oauth_consent_user_id_idx").on(table.userId),
  ]
);
