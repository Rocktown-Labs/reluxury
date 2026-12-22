/* oxlint-disable complexity, unicorn/no-await-expression-member */
import { readFileSync, readdirSync } from "node:fs";

import {
  getPermissionsForRole,
  hasPermission,
} from "@reluxury/auth/permissions";
import * as schema from "@reluxury/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Miniflare } from "miniflare";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  adminGetConnectOverview,
  adminPaySellerPayout,
  adminRefreshSellerStatus,
  adminStartSellerOnboarding,
  getMySellerStatus,
  startMySellerOnboarding,
} from "@/functions/connect";
import { adminMarkConsignmentInStoreSale } from "@/functions/consignment";
import { handleStripeWebhook } from "@/functions/stripe-webhook";
import { auditAction } from "@/lib/audit";
import {
  applyRefundToSellerPayouts,
  mapStripeAccountState,
  recordConsignmentPayoutForInStoreSale,
  recordConsignmentPayoutsForOrderPaid,
  sellerPayoutsReady,
  syncTransferPayoutFromStripe,
} from "@/lib/connect";
import {
  formatConnectCurrency,
  getConnectStatusLabel,
  payoutNeedsManualReview,
} from "@/lib/connect-shared";
import {
  assertConnectTestMode,
  createStripeConnectAccount,
  signStripeWebhookPayload,
  STRIPE_API_BASE,
} from "@/lib/stripe";

const hoisted = vi.hoisted(() => ({
  env: {
    ADMIN_EMAILS: "owner@example.invalid",
    BETTER_AUTH_URL: "https://pr-18.reluxury.shop",
    STRIPE_MODE: "test",
    STRIPE_SECRET_KEY: "sk_test_reluxury_connect_key",
    STRIPE_WEBHOOK_SECRET: "whsec_reluxury_connect",
  } as Record<string, string | undefined>,
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => ({
    handler(fn: unknown) {
      return fn;
    },
    inputValidator() {
      return this;
    },
    middleware() {
      return this;
    },
  }),
}));
vi.mock("@reluxury/env/server", () => ({ env: hoisted.env }));
vi.mock("@/lib/audit", () => ({ auditAction: vi.fn() }));
vi.mock("@/middleware/auth", () => ({ authMiddleware: {} }));
vi.mock("@/lib/shippo", () => ({ shippo: {} }));
vi.mock("@/lib/admin-notify", () => ({ notifyAdmin: vi.fn() }));
vi.mock("@reluxury/db", () => ({
  createDb: () => database,
  readBusinessContact: vi.fn().mockResolvedValue(null),
}));

const TEST_KEY = "sk_test_reluxury_connect_key";
const WEBHOOK_SECRET = "whsec_reluxury_connect";

let database: ReturnType<typeof drizzle<typeof schema>>;
let mf: Miniflare;

interface StripeCall {
  body: URLSearchParams | null;
  headers: Record<string, string>;
  method: string;
  path: string;
}

interface MockAccount {
  charges_enabled: boolean;
  details_submitted: boolean;
  disabled_reason: string | null;
  email: string;
  id: string;
  object: string;
  payouts_enabled: boolean;
  requirements: {
    currently_due: string[];
    disabled_reason: string | null;
    past_due: string[];
  };
}

let stripeCalls: StripeCall[] = [];
let accounts: Map<string, MockAccount>;
let accountsByIdempotencyKey: Map<string, MockAccount>;
let transfersByIdempotencyKey: Map<string, Record<string, unknown>>;
let transfersById: Map<string, Record<string, unknown>>;
let failNextTransfer: {
  code?: string;
  message: string;
  status: number;
  type?: string;
} | null;
let accountSequence = 0;

function resetStripeMock() {
  stripeCalls = [];
  accounts = new Map();
  accountsByIdempotencyKey = new Map();
  transfersByIdempotencyKey = new Map();
  transfersById = new Map();
  failNextTransfer = null;
  accountSequence = 0;
}

function stripeJson(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

async function stripeFetchMock(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const url = String(input);
  if (!url.startsWith(STRIPE_API_BASE)) {
    throw new Error(`Unexpected external fetch: ${url}`);
  }
  const path = url.slice(STRIPE_API_BASE.length);
  const method = init?.method ?? "GET";
  const headers: Record<string, string> = {};
  if (init?.headers && !Array.isArray(init.headers)) {
    if (init.headers instanceof Headers) {
      for (const [key, value] of init.headers.entries()) {
        headers[key] = value;
      }
    } else {
      for (const [key, value] of Object.entries(init.headers)) {
        headers[key] = String(value);
      }
    }
  }
  const rawBody = init?.body ? String(init.body) : "";
  const body = rawBody ? new URLSearchParams(rawBody) : null;
  stripeCalls.push({ body, headers, method, path });

  if (method === "POST" && path === "/accounts") {
    const idempotencyKey = headers["Idempotency-Key"] ?? "";
    const existing = accountsByIdempotencyKey.get(idempotencyKey);
    if (existing) {
      return stripeJson(existing);
    }
    if (!body?.get("email")) {
      return stripeJson({ error: { message: "email required" } }, 400);
    }
    accountSequence += 1;
    const account: MockAccount = {
      charges_enabled: false,
      details_submitted: false,
      disabled_reason: null,
      email: body.get("email") ?? "",
      id: `acct_test_${accountSequence}`,
      object: "account",
      payouts_enabled: false,
      requirements: {
        currently_due: ["external_account"],
        disabled_reason: null,
        past_due: [],
      },
    };
    accounts.set(account.id, account);
    accountsByIdempotencyKey.set(idempotencyKey, account);
    return stripeJson(account);
  }

  const accountMatch = /^\/accounts\/([^/]+)$/.exec(path);
  if (accountMatch && method === "GET") {
    const account = accounts.get(decodeURIComponent(accountMatch[1] ?? ""));
    if (!account) {
      return stripeJson({ error: { message: "No such account" } }, 404);
    }
    return stripeJson(account);
  }

  if (method === "POST" && path === "/account_links") {
    if (!body?.get("account") || body.get("type") !== "account_onboarding") {
      return stripeJson({ error: { message: "invalid account link" } }, 400);
    }
    return stripeJson({
      expires_at: 1_900_000_000,
      object: "account_link",
      url: `https://connect.stripe.com/setup/e/${body.get("account")}/test`,
    });
  }

  if (method === "POST" && path === "/transfers") {
    const idempotencyKey = headers["Idempotency-Key"] ?? "";
    const existing = transfersByIdempotencyKey.get(idempotencyKey);
    if (existing) {
      return stripeJson(existing);
    }
    if (failNextTransfer) {
      const error = failNextTransfer;
      failNextTransfer = null;
      return stripeJson(
        {
          error: {
            code: error.code,
            message: error.message,
            type: error.type ?? "invalid_request_error",
          },
        },
        error.status
      );
    }
    const destination = body?.get("destination") ?? "";
    if (!accounts.has(destination)) {
      return stripeJson(
        { error: { message: "No such connected account" } },
        400
      );
    }
    const transfer = {
      amount: Number(body?.get("amount") ?? 0),
      amount_reversed: 0,
      currency: "usd",
      destination,
      id: `tr_test_${transfersById.size + 1}`,
      object: "transfer",
      reversed: false,
    };
    transfersByIdempotencyKey.set(idempotencyKey, transfer);
    transfersById.set(transfer.id, transfer);
    return stripeJson(transfer);
  }

  throw new Error(`Unhandled Stripe mock request: ${method} ${path}`);
}

async function run(sql: string) {
  const d1 = await mf.getD1Database("DB");
  return d1.prepare(sql).run();
}

async function queryAll<T>(sql: string, ...params: unknown[]): Promise<T[]> {
  const d1 = await mf.getD1Database("DB");
  const result = await d1
    .prepare(sql)
    .bind(...params)
    .all<Record<string, unknown>>();
  return (result.results ?? []) as T[];
}

function sessionContext(
  user: { email: string; id: string; name: string; role?: string },
  staff: unknown = null
) {
  return {
    session: {
      session: { id: `sess-${user.id}`, token: `tok-${user.id}` },
      staff,
      user: {
        banned: false,
        email: user.email,
        emailVerified: true,
        id: user.id,
        name: user.name,
        role: user.role ?? "customer",
      },
    },
  };
}

const ownerUser = {
  email: "owner-inbox@example.invalid",
  id: "connect-owner",
  name: "Shop Owner",
  role: "admin",
};
const sellerUser = {
  email: "seller.synth@example.invalid",
  id: "connect-seller-user",
  name: "Synth Seller",
};
const otherUser = {
  email: "other.synth@example.invalid",
  id: "connect-other-user",
  name: "Other Synth",
};
const fulfillmentUser = {
  email: "fulfillment@example.invalid",
  id: "connect-fulfillment",
  name: "Shop Fulfillment",
};

const ownerStaff = {
  id: "connect-staff-owner",
  isActive: true,
  permissions: [],
  role: "owner",
  title: null,
};
const fulfillmentStaff = {
  id: "connect-staff-fulfillment",
  isActive: true,
  permissions: ["orders.manage"],
  role: "fulfillment",
  title: null,
};
const ownerContext = sessionContext(ownerUser, ownerStaff);
const fulfillmentContext = sessionContext(fulfillmentUser, fulfillmentStaff);

async function seedSellers() {
  await database.insert(schema.user).values([
    {
      email: ownerUser.email,
      emailVerified: true,
      id: ownerUser.id,
      name: ownerUser.name,
      role: "admin",
    },
    {
      email: sellerUser.email,
      emailVerified: true,
      id: sellerUser.id,
      name: sellerUser.name,
      role: "customer",
    },
    {
      email: otherUser.email,
      emailVerified: true,
      id: otherUser.id,
      name: otherUser.name,
      role: "customer",
    },
    {
      email: fulfillmentUser.email,
      emailVerified: true,
      id: fulfillmentUser.id,
      name: fulfillmentUser.name,
      role: "customer",
    },
  ]);
  await database.insert(schema.staffMembers).values([
    {
      id: ownerStaff.id,
      isActive: true,
      permissions: "[]",
      role: "owner",
      userId: ownerUser.id,
    },
    {
      id: fulfillmentStaff.id,
      isActive: true,
      permissions: JSON.stringify(fulfillmentStaff.permissions),
      role: "fulfillment",
      userId: fulfillmentUser.id,
    },
  ]);
}

async function seedConsignmentSale(input: {
  itemId?: string;
  orderId?: string;
  productId?: string;
  sellerEmail?: string | null;
  salePrice?: number;
  commissionPercent?: number | null;
}) {
  const itemId = input.itemId ?? "ci-1";
  const productId = input.productId ?? `prod-${itemId}`;
  const orderId = input.orderId ?? "order-1";
  const salePrice = input.salePrice ?? 100;
  const now = Date.now();
  await database.insert(schema.products).values({
    id: productId,
    isActive: true,
    price: salePrice,
    quantity: 0,
    slug: `slug-${productId}`,
    title: `Consignment ${itemId}`,
  });
  await database.insert(schema.orders).values({
    email: "buyer@example.invalid",
    id: orderId,
    name: "Synth Buyer",
    orderNumber: `ORD-${orderId}`,
    paidAt: new Date(now),
    paymentStatus: "paid",
    refundedAmount: 0,
    subtotal: salePrice,
    total: salePrice,
  });
  await database.insert(schema.orderItems).values({
    id: `oi-${itemId}`,
    orderId,
    price: salePrice,
    productId,
    quantity: 1,
    title: `Consignment ${itemId}`,
  });
  await database.insert(schema.consignmentItems).values({
    commissionPercent:
      input.commissionPercent === undefined ? 20 : input.commissionPercent,
    id: itemId,
    listingPrice: salePrice,
    ownershipMode: "consignment",
    payoutTiming: "on_sale",
    productId,
    sellerEmail:
      input.sellerEmail === undefined ? sellerUser.email : input.sellerEmail,
    sellerName: "Synth Seller",
    soldOrderId: orderId,
    status: "sold_online",
    termsAgreedAt: new Date(now),
    termsStatus: "agreed",
    title: "Consignment Jacket",
  });
  return { itemId, orderId, productId };
}

async function enableAccount(accountId: string) {
  const account = accounts.get(accountId);
  if (!account) {
    throw new Error("Mock account missing");
  }
  // Seller accounts only request the transfers capability, so charges stays
  // disabled while payouts and onboarding complete.
  account.charges_enabled = false;
  account.details_submitted = true;
  account.payouts_enabled = true;
  account.requirements = {
    currently_due: [],
    disabled_reason: null,
    past_due: [],
  };
}

async function deliverWebhook(event: {
  data: { object: Record<string, unknown> };
  id: string;
  livemode?: boolean;
  type: string;
}) {
  const payload = JSON.stringify({
    ...event,
    api_version: "2025-02-24.acacia",
    created: Math.floor(Date.now() / 1000),
    livemode: event.livemode ?? false,
    object: "event",
  });
  const signature = await signStripeWebhookPayload({
    payload,
    secret: WEBHOOK_SECRET,
  });
  return handleStripeWebhook(
    new Request("https://pr-18.reluxury.shop/api/webhooks/stripe", {
      body: payload,
      headers: {
        "content-type": "application/json",
        "stripe-signature": signature,
      },
      method: "POST",
    }),
    WEBHOOK_SECRET
  );
}

beforeAll(async () => {
  mf = new Miniflare({
    compatibilityDate: "2026-05-01",
    d1Databases: ["DB"],
    modules: true,
    script: "export default {fetch(){return new Response()}}",
  });
  const d1 = await mf.getD1Database("DB");
  database = drizzle(d1, { schema });
  const dir = "../../packages/db/src/alchemy-migrations/";
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 target
    .sort()) {
    const text = readFileSync(dir + file, "utf-8");
    for (const statement of text.split(
      file.startsWith("0012")
        ? "--> statement-breakpoint"
        : /;\s*(?:--> statement-breakpoint)?(?=\s*\n|$)/
    )) {
      if (statement.replaceAll(/--.*/g, "").trim()) {
        await d1.prepare(statement).run();
      }
    }
  }
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  vi.mocked(auditAction).mockClear();
  resetStripeMock();
  hoisted.env.STRIPE_MODE = "test";
  hoisted.env.STRIPE_SECRET_KEY = TEST_KEY;
  vi.stubGlobal("fetch", vi.fn(stripeFetchMock));
  for (const table of [
    "payment_webhook_events",
    "connect_payouts",
    "connect_sellers",
    "order_items",
    "orders",
    "consignment_items",
    "products",
    "staff_members",
    "user",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential fixture cleanup
    await run(`delete from ${table}`);
  }
  await seedSellers();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Connect shared presentation helpers", () => {
  it("keeps seller and payout status labels domain-explicit", () => {
    expect(getConnectStatusLabel("pending", "seller")).toBe(
      "Onboarding pending"
    );
    expect(getConnectStatusLabel("pending", "payout")).toBe("pending");
    expect(getConnectStatusLabel("enabled", "seller")).toBe(
      "Enabled — ready for payouts"
    );
    expect(getConnectStatusLabel("blocked", "payout")).toBe("Blocked");
  });

  it("formats major and zero-decimal currencies correctly", () => {
    expect(formatConnectCurrency(8400, "usd")).toBe("$84.00");
    expect(formatConnectCurrency(8400, "jpy")).toContain("8,400");
    expect(formatConnectCurrency(12_340, "kwd")).toContain("12.340");
  });

  it("detects the shared manual-review marker case-insensitively", () => {
    expect(
      payoutNeedsManualReview("Partial refund after payout — Manual Review")
    ).toBe(true);
    expect(payoutNeedsManualReview("Seller has not started onboarding")).toBe(
      false
    );
    expect(payoutNeedsManualReview(null)).toBe(false);
  });
});

describe("Connect permissions and live-mode rejection", () => {
  it("grants payouts.manage only to owner and admin presets", () => {
    expect(getPermissionsForRole("owner")).toContain("payouts.manage");
    expect(getPermissionsForRole("admin")).toContain("payouts.manage");
    for (const role of [
      "manager",
      "tailor",
      "fulfillment",
      "custom",
    ] as const) {
      expect(getPermissionsForRole(role)).not.toContain("payouts.manage");
    }
    expect(
      hasPermission({ permissions: ["payouts.manage"] }, "payouts.manage")
    ).toBe(true);
  });

  it("blocks staff without payouts.manage from payout admin endpoints", async () => {
    await expect(
      Reflect.apply(adminGetConnectOverview, null, [
        { context: fulfillmentContext },
      ])
    ).rejects.toThrow("payouts.manage");
    await expect(
      Reflect.apply(adminStartSellerOnboarding, null, [
        {
          context: fulfillmentContext,
          data: { email: sellerUser.email, name: sellerUser.name },
        },
      ])
    ).rejects.toThrow("payouts.manage");
    await expect(
      Reflect.apply(adminPaySellerPayout, null, [
        { context: fulfillmentContext, data: { payoutId: "any" } },
      ])
    ).rejects.toThrow("payouts.manage");
    expect(stripeCalls).toHaveLength(0);
  });

  it("refuses live-mode Stripe Connect calls before hitting Stripe", async () => {
    hoisted.env.STRIPE_MODE = "live";
    hoisted.env.STRIPE_SECRET_KEY = "sk_live_never_call";
    expect(() => assertConnectTestMode()).toThrow("test-mode only");
    await expect(
      createStripeConnectAccount({
        email: sellerUser.email,
        idempotencyKey: "live-should-fail",
        name: "Live Seller",
      })
    ).rejects.toThrow("test-mode only");
    await expect(
      Reflect.apply(adminStartSellerOnboarding, null, [
        {
          context: ownerContext,
          data: { email: sellerUser.email, name: "Live Seller" },
        },
      ])
    ).rejects.toThrow("live payouts are disabled");
    await expect(
      Reflect.apply(startMySellerOnboarding, null, [
        { context: sessionContext(sellerUser) },
      ])
    ).rejects.toThrow("live payouts are disabled");

    const overview = (await Reflect.apply(adminGetConnectOverview, null, [
      { context: ownerContext },
    ])) as { connectEnabled: boolean; mode: string };
    expect(overview).toMatchObject({ connectEnabled: false, mode: "live" });

    // A live key on a test-mode stage is also refused.
    hoisted.env.STRIPE_MODE = "test";
    expect(() => assertConnectTestMode()).toThrow("test secret key");
    expect(stripeCalls).toHaveLength(0);
    const [sellerCount] = await queryAll<{ count: number }>(
      "select count(*) as count from connect_sellers"
    );
    expect(sellerCount?.count).toBe(0);
  });
});

describe("seller onboarding", () => {
  it("creates a test-mode Express account and hosted onboarding link, reusing the account on retry", async () => {
    const first = (await Reflect.apply(adminStartSellerOnboarding, null, [
      {
        context: ownerContext,
        data: { email: sellerUser.email, name: "Synth Seller" },
      },
    ])) as {
      linkUrl: string;
      seller: { onboardingStatus: string; stripeAccountId: string };
    };
    expect(first.linkUrl).toContain("https://connect.stripe.com/setup/e/");
    expect(first.seller).toMatchObject({
      onboardingStatus: "pending",
      stripeAccountId: "acct_test_1",
    });
    const accountCall = stripeCalls.find((call) => call.path === "/accounts");
    expect(accountCall?.body?.get("type")).toBe("express");
    expect(accountCall?.body?.get("email")).toBe(sellerUser.email);
    expect(accountCall?.body?.get("capabilities[transfers][requested]")).toBe(
      "true"
    );
    const linkCall = stripeCalls.find((call) => call.path === "/account_links");
    expect(linkCall?.body?.get("type")).toBe("account_onboarding");
    expect(linkCall?.body?.get("refresh_url")).toBe(
      "https://pr-18.reluxury.shop/seller?refresh=1"
    );
    expect(linkCall?.body?.get("return_url")).toBe(
      "https://pr-18.reluxury.shop/seller?returned=1"
    );

    const second = (await Reflect.apply(adminStartSellerOnboarding, null, [
      {
        context: ownerContext,
        data: { email: "SELLER.SYNTH@example.invalid", name: "Synth Seller" },
      },
    ])) as { seller: { stripeAccountId: string } };
    expect(second.seller.stripeAccountId).toBe("acct_test_1");
    expect(
      stripeCalls.filter((call) => call.path === "/accounts")
    ).toHaveLength(1);
    expect(
      stripeCalls.some(
        (call) => call.method === "GET" && call.path === "/accounts/acct_test_1"
      )
    ).toBe(true);

    const sellers = await queryAll<{
      email: string;
      id: string;
      onboarding_status: string;
      stripe_account_id: string;
    }>(
      "select email, id, onboarding_status, stripe_account_id from connect_sellers"
    );
    expect(sellers).toHaveLength(1);
    expect(sellers[0]).toMatchObject({
      email: sellerUser.email,
      onboarding_status: "pending",
      stripe_account_id: "acct_test_1",
    });
    expect(auditAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "connect.seller_onboarding_started",
        entityType: "connect_seller",
      })
    );
  });

  it("lets a signed-in seller self-serve onboarding and only see their own status", async () => {
    const started = (await Reflect.apply(startMySellerOnboarding, null, [
      { context: sessionContext(sellerUser) },
    ])) as { linkUrl: string; seller: { id: string } };
    expect(started.linkUrl).toContain("acct_test_1");

    const { orderId } = await seedConsignmentSale({});
    await recordConsignmentPayoutsForOrderPaid(database, { id: orderId });
    await seedConsignmentSale({
      itemId: "ci-other",
      orderId: "order-other",
      sellerEmail: otherUser.email,
    });
    await recordConsignmentPayoutsForOrderPaid(database, {
      id: "order-other",
    });

    const mine = (await Reflect.apply(getMySellerStatus, null, [
      { context: sessionContext(sellerUser) },
    ])) as {
      payouts: { sellerEmail: string }[];
      seller: { email: string } | null;
    };
    expect(mine.seller?.email).toBe(sellerUser.email);
    expect(mine.payouts).toHaveLength(1);
    expect(mine.payouts[0]?.sellerEmail).toBe(sellerUser.email);

    const strangers = (await Reflect.apply(getMySellerStatus, null, [
      {
        context: sessionContext({
          ...otherUser,
          email: "nobody@example.invalid",
        }),
      },
    ])) as { payouts: unknown[]; seller: unknown };
    expect(strangers).toEqual({ payouts: [], seller: null });
  });

  it("maps Stripe account state into onboarding status and readiness", () => {
    expect(
      mapStripeAccountState({
        charges_enabled: false,
        details_submitted: false,
        id: "acct_pending",
        payouts_enabled: false,
        requirements: { currently_due: ["external_account"] },
      })
    ).toMatchObject({
      onboardingStatus: "pending",
      requirementsDue: ["external_account"],
    });

    expect(
      mapStripeAccountState({
        charges_enabled: true,
        details_submitted: true,
        id: "acct_enabled",
        payouts_enabled: true,
        requirements: { currently_due: [], past_due: [] },
      })
    ).toMatchObject({ onboardingStatus: "enabled" });

    // Transfers-only Express accounts never enable charges, but payouts ready
    // still means onboarding is complete.
    expect(
      mapStripeAccountState({
        charges_enabled: false,
        details_submitted: true,
        id: "acct_transfers_only",
        payouts_enabled: true,
        requirements: { currently_due: [], past_due: [] },
      })
    ).toMatchObject({
      chargesEnabled: false,
      onboardingStatus: "enabled",
      payoutsEnabled: true,
    });

    expect(
      mapStripeAccountState({
        charges_enabled: true,
        details_submitted: true,
        disabled_reason: "requirements.past_due",
        id: "acct_disabled",
        payouts_enabled: false,
        requirements: { currently_due: [] },
      })
    ).toMatchObject({
      disabledReason: "requirements.past_due",
      onboardingStatus: "disabled",
    });

    const base = {
      chargesEnabled: true,
      detailsSubmitted: true,
      disabledReason: null,
      payoutsEnabled: true,
      requirementsDue: "[]",
    };
    expect(sellerPayoutsReady(base)).toBe(true);
    expect(sellerPayoutsReady({ ...base, chargesEnabled: false })).toBe(true);
    expect(sellerPayoutsReady({ ...base, payoutsEnabled: false })).toBe(false);
    expect(sellerPayoutsReady({ ...base, detailsSubmitted: false })).toBe(
      false
    );
    expect(
      sellerPayoutsReady({ ...base, disabledReason: "rejected.fraud" })
    ).toBe(false);
    expect(
      sellerPayoutsReady({ ...base, requirementsDue: '["external_account"]' })
    ).toBe(false);
    expect(sellerPayoutsReady(null)).toBe(false);
  });
});

describe("payout eligibility, dedupe and refunds", () => {
  it("records one blocked payout per consignment sale and promotes it after onboarding completes", async () => {
    const { itemId, orderId } = await seedConsignmentSale({
      salePrice: 100,
    });
    const first = await recordConsignmentPayoutForInStoreSale(database, {
      item: {
        commissionPercent: 20,
        id: itemId,
        ownershipMode: "consignment",
        payoutTiming: "on_sale",
        sellerEmail: sellerUser.email,
        sellerName: "Synth Seller",
        termsStatus: "agreed",
      },
      saleAmount: 100,
    });
    expect(first).toMatchObject({
      amountCents: 8000,
      commissionAmountCents: 2000,
      status: "blocked",
    });
    expect(first?.statusReason).toBe(
      "Seller has not started payout onboarding"
    );

    // Duplicate ledger write is deduped by sourceKey.
    const duplicate = await recordConsignmentPayoutForInStoreSale(database, {
      item: {
        commissionPercent: 20,
        id: itemId,
        ownershipMode: "consignment",
        payoutTiming: "on_sale",
        sellerEmail: sellerUser.email,
        sellerName: "Synth Seller",
        termsStatus: "agreed",
      },
      saleAmount: 100,
    });
    expect(duplicate?.id).toBe(first?.id);

    // Non-consignment or unagreed items never create obligations.
    expect(
      await recordConsignmentPayoutForInStoreSale(database, {
        item: {
          commissionPercent: 20,
          id: itemId,
          ownershipMode: "outright",
          payoutTiming: "on_sale",
          sellerEmail: sellerUser.email,
          sellerName: "Synth Seller",
          termsStatus: "agreed",
        },
        saleAmount: 100,
      })
    ).toBeNull();
    expect(
      await recordConsignmentPayoutForInStoreSale(database, {
        item: {
          commissionPercent: 20,
          id: itemId,
          ownershipMode: "consignment",
          payoutTiming: "on_sale",
          sellerEmail: sellerUser.email,
          sellerName: "Synth Seller",
          termsStatus: "unset",
        },
        saleAmount: 100,
      })
    ).toBeNull();

    // Start onboarding, then Stripe reports the account as fully enabled.
    const started = (await Reflect.apply(adminStartSellerOnboarding, null, [
      {
        context: ownerContext,
        data: { email: sellerUser.email, name: "Synth Seller" },
      },
    ])) as { seller: { id: string; stripeAccountId: string } };
    await enableAccount(started.seller.stripeAccountId);

    // Webhook path: account.updated promotes blocked payouts to eligible.
    const response = await deliverWebhook({
      data: {
        object: accounts.get(
          started.seller.stripeAccountId
        ) as unknown as Record<string, unknown>,
      },
      id: "evt_account_updated_1",
      type: "account.updated",
    });
    expect(response.status).toBe(200);

    const [seller] = await queryAll<{
      charges_enabled: number;
      onboarding_status: string;
      payouts_enabled: number;
    }>(
      "select charges_enabled, onboarding_status, payouts_enabled from connect_sellers"
    );
    expect(seller).toMatchObject({
      charges_enabled: 0,
      onboarding_status: "enabled",
      payouts_enabled: 1,
    });
    const [payout] = await queryAll<{
      amount_cents: number;
      status: string;
      status_reason: string;
    }>("select amount_cents, status, status_reason from connect_payouts");
    expect(payout).toMatchObject({
      amount_cents: 8000,
      status: "eligible",
    });
    expect(payout?.status_reason).toContain("eligible");

    // Duplicate webhook delivery is idempotent and creates no extra rows.
    const again = await deliverWebhook({
      data: {
        object: accounts.get(
          started.seller.stripeAccountId
        ) as unknown as Record<string, unknown>,
      },
      id: "evt_account_updated_1",
      type: "account.updated",
    });
    expect(again.status).toBe(200);
    const [count] = await queryAll<{ count: number }>(
      "select count(*) as count from connect_payouts"
    );
    expect(count?.count).toBe(1);

    // Admin refresh also syncs state from Stripe.
    const syncResult = (await Reflect.apply(adminRefreshSellerStatus, null, [
      { context: ownerContext, data: { sellerId: started.seller.id } },
    ])) as { seller: { onboardingStatus: string } };
    expect(syncResult.seller.onboardingStatus).toBe("enabled");
    expect(orderId).toBe("order-1");
  });

  it("records payouts for paid online orders idempotently and adjusts or reverses them on refunds", async () => {
    const { orderId } = await seedConsignmentSale({
      commissionPercent: 25,
      salePrice: 120,
    });
    const created = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      amountCents: 9000,
      commissionAmountCents: 3000,
      orderId,
      source: "online_order",
      status: "blocked",
    });
    expect(
      (await recordConsignmentPayoutsForOrderPaid(database, { id: orderId }))
        .length
    ).toBe(1);
    const [initialCount] = await queryAll<{ count: number }>(
      "select count(*) as count from connect_payouts"
    );
    expect(initialCount?.count).toBe(1);

    // Partial refund of $30 on a $120 order leaves 75% payable.
    await database
      .update(schema.orders)
      .set({ paymentStatus: "partially_refunded", refundedAmount: 30 })
      .where(eq(schema.orders.id, orderId));
    await applyRefundToSellerPayouts(database, orderId);
    const [partial] = await queryAll<{
      amount_cents: number;
      commission_amount_cents: number;
      refunded_cents: number;
      status: string;
    }>(
      "select amount_cents, commission_amount_cents, refunded_cents, status from connect_payouts"
    );
    expect(partial).toMatchObject({
      amount_cents: 6750,
      commission_amount_cents: 2250,
      refunded_cents: 2250,
    });

    // Full refund reverses the remaining obligation.
    await database
      .update(schema.orders)
      .set({ paymentStatus: "refunded", refundedAmount: 120 })
      .where(eq(schema.orders.id, orderId));
    await applyRefundToSellerPayouts(database, orderId);
    const [reversed] = await queryAll<{
      amount_cents: number;
      refunded_cents: number;
      status: string;
      status_reason: string;
    }>(
      "select amount_cents, refunded_cents, status, status_reason from connect_payouts"
    );
    expect(reversed).toMatchObject({
      amount_cents: 0,
      refunded_cents: 9000,
      status: "reversed",
    });
    expect(reversed?.status_reason).toBe("Order fully refunded");
  });

  it("flags a paid payout for manual recovery when the order is later fully refunded", async () => {
    const { orderId } = await seedConsignmentSale({
      commissionPercent: 20,
      salePrice: 100,
    });
    const [payout] = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    if (!payout) {
      throw new Error("payout not created");
    }
    // Simulate an already sent transfer.
    await database
      .update(schema.connectPayouts)
      .set({
        paidAt: new Date(),
        status: "paid",
        stripeTransferId: "tr_test_existing",
      })
      .where(eq(schema.connectPayouts.id, payout.id));
    await database
      .update(schema.orders)
      .set({ paymentStatus: "refunded", refundedAmount: 100 })
      .where(eq(schema.orders.id, orderId));
    await applyRefundToSellerPayouts(database, orderId);
    const [row] = await queryAll<{
      status: string;
      status_reason: string;
      stripe_transfer_id: string;
    }>("select status, status_reason, stripe_transfer_id from connect_payouts");
    expect(row).toMatchObject({
      status: "reversed",
      status_reason: "Refund after payout — manual recovery required",
      stripe_transfer_id: "tr_test_existing",
    });
  });

  it("aggregates duplicate order lines for the same consignment product", async () => {
    const { itemId, orderId, productId } = await seedConsignmentSale({
      commissionPercent: 20,
      salePrice: 100,
    });
    await database.insert(schema.orderItems).values({
      id: `oi-extra-${itemId}`,
      orderId,
      price: 25,
      productId,
      quantity: 2,
      title: "Consignment extra line",
    });
    const created = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      amountCents: 12_000,
      commissionAmountCents: 3000,
      saleAmountCents: 15_000,
    });
  });

  it("allocates refunds against shipping and non-consignment amounts first", async () => {
    const { orderId } = await seedConsignmentSale({
      commissionPercent: 20,
      salePrice: 100,
    });
    const [payout] = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    if (!payout) {
      throw new Error("payout not created");
    }
    // Order total includes $10 shipping on top of the $100 consignment sale.
    await database
      .update(schema.orders)
      .set({
        paymentStatus: "partially_refunded",
        refundedAmount: 10,
        subtotal: 100,
        total: 110,
      })
      .where(eq(schema.orders.id, orderId));
    await applyRefundToSellerPayouts(database, orderId);
    let [row] = await queryAll<{
      amount_cents: number;
      refunded_cents: number;
      status: string;
    }>(
      "select amount_cents, refunded_cents, status from connect_payouts where id = ?",
      payout.id
    );
    expect(row).toMatchObject({
      amount_cents: 8000,
      refunded_cents: 0,
      status: "blocked",
    });

    // A $30 refund consumes the $10 shipping plus $20 of the consignment sale.
    await database
      .update(schema.orders)
      .set({ refundedAmount: 30 })
      .where(eq(schema.orders.id, orderId));
    await applyRefundToSellerPayouts(database, orderId);
    [row] = await queryAll<{
      amount_cents: number;
      refunded_cents: number;
      status: string;
    }>(
      "select amount_cents, refunded_cents, status from connect_payouts where id = ?",
      payout.id
    );
    expect(row).toMatchObject({
      amount_cents: 6400,
      refunded_cents: 1600,
      status: "blocked",
    });

    // A full refund including shipping reverses the remaining obligation.
    await database
      .update(schema.orders)
      .set({ paymentStatus: "refunded", refundedAmount: 110 })
      .where(eq(schema.orders.id, orderId));
    await applyRefundToSellerPayouts(database, orderId);
    [row] = await queryAll<{
      amount_cents: number;
      refunded_cents: number;
      status: string;
    }>(
      "select amount_cents, refunded_cents, status from connect_payouts where id = ?",
      payout.id
    );
    expect(row).toMatchObject({
      amount_cents: 0,
      refunded_cents: 8000,
      status: "reversed",
    });
  });

  it("records a ledger payout when staff mark a consignment item sold in store", async () => {
    await database.insert(schema.products).values({
      id: "prod-instore",
      isActive: true,
      price: 90,
      quantity: 1,
      slug: "prod-instore",
      title: "In-store jacket",
    });
    await database.insert(schema.consignmentItems).values({
      commissionPercent: 10,
      id: "ci-instore",
      listingPrice: 90,
      ownershipMode: "consignment",
      payoutTiming: "on_sale",
      productId: "prod-instore",
      sellerEmail: sellerUser.email,
      sellerName: "Synth Seller",
      status: "listed",
      termsAgreedAt: new Date(),
      termsStatus: "agreed",
      title: "In-store jacket",
    });
    await expect(
      Reflect.apply(adminMarkConsignmentInStoreSale, null, [
        {
          context: fulfillmentContext,
          data: { itemId: "ci-instore", salePrice: 90 },
        },
      ])
    ).rejects.toThrow("intake.manage");

    await Reflect.apply(adminMarkConsignmentInStoreSale, null, [
      {
        context: ownerContext,
        data: { itemId: "ci-instore", note: "Synthetic sale", salePrice: 90 },
      },
    ]);
    const [payout] = await queryAll<{
      amount_cents: number;
      commission_amount_cents: number;
      sale_amount_cents: number;
      source: string;
      status: string;
    }>(
      "select amount_cents, commission_amount_cents, sale_amount_cents, source, status from connect_payouts"
    );
    expect(payout).toMatchObject({
      amount_cents: 8100,
      commission_amount_cents: 900,
      sale_amount_cents: 9000,
      source: "in_store_sale",
      status: "blocked",
    });
    const [item] = await queryAll<{ status: string }>(
      "select status from consignment_items where id = ?",
      "ci-instore"
    );
    expect(item?.status).toBe("sold_in_store");
    const [product] = await queryAll<{ is_active: number; quantity: number }>(
      "select is_active, quantity from products where id = ?",
      "prod-instore"
    );
    expect(product).toMatchObject({ is_active: 0, quantity: 0 });

    // A retry that changes the sale price must not silently keep a stale
    // obligation computed from the earlier amount.
    await expect(
      recordConsignmentPayoutForInStoreSale(database, {
        item: {
          commissionPercent: 10,
          id: "ci-instore",
          listingPrice: 90,
          ownershipMode: "consignment",
          payoutTiming: "on_sale",
          sellerEmail: sellerUser.email,
          sellerName: "Synth Seller",
          termsStatus: "agreed",
        },
        saleAmount: 95,
      })
    ).rejects.toThrow("different amount");
  });
});

describe("payout execution and transfer webhooks", () => {
  async function onboardAndEnableSeller() {
    const started = (await Reflect.apply(adminStartSellerOnboarding, null, [
      {
        context: ownerContext,
        data: { email: sellerUser.email, name: "Synth Seller" },
      },
    ])) as { seller: { id: string; stripeAccountId: string } };
    await enableAccount(started.seller.stripeAccountId);
    await Reflect.apply(adminRefreshSellerStatus, null, [
      { context: ownerContext, data: { sellerId: started.seller.id } },
    ]);
    return started.seller;
  }

  it("sends a transfer in test mode, is idempotent on repeat, and marks the payout paid", async () => {
    const seller = await onboardAndEnableSeller();
    const { orderId } = await seedConsignmentSale({
      commissionPercent: 20,
      salePrice: 100,
    });
    const [payout] = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    if (!payout) {
      throw new Error("payout not created");
    }
    expect(payout.status).toBe("eligible");

    const first = (await Reflect.apply(adminPaySellerPayout, null, [
      { context: ownerContext, data: { payoutId: payout.id } },
    ])) as {
      alreadyPaid: boolean;
      payout: { paidAt: Date | null; status: string; stripeTransferId: string };
    };
    expect(first.alreadyPaid).toBe(false);
    expect(first.payout).toMatchObject({
      status: "paid",
      stripeTransferId: "tr_test_1",
    });
    expect(first.payout.paidAt).toBeTruthy();
    const transferCalls = stripeCalls.filter(
      (call) => call.path === "/transfers"
    );
    expect(transferCalls).toHaveLength(1);
    expect(transferCalls[0]?.body?.get("amount")).toBe("8000");
    expect(transferCalls[0]?.body?.get("destination")).toBe(
      seller.stripeAccountId
    );
    expect(transferCalls[0]?.body?.get("metadata[payoutId]")).toBe(payout.id);
    expect(transferCalls[0]?.headers["Idempotency-Key"]).toBe(
      payout.idempotencyKey
    );

    const second = (await Reflect.apply(adminPaySellerPayout, null, [
      { context: ownerContext, data: { payoutId: payout.id } },
    ])) as { alreadyPaid: boolean };
    expect(second.alreadyPaid).toBe(true);
    expect(
      stripeCalls.filter((call) => call.path === "/transfers")
    ).toHaveLength(1);

    const [row] = await queryAll<{
      paid_at: number;
      status: string;
      stripe_transfer_id: string;
    }>(
      "select paid_at, status, stripe_transfer_id from connect_payouts where id = ?",
      payout.id
    );
    expect(row?.status).toBe("paid");
    expect(row?.stripe_transfer_id).toBe("tr_test_1");
    expect(row?.paid_at).toBeGreaterThan(0);
    expect(auditAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "connect.payout_paid",
        entityType: "connect_payout",
      })
    );
  });

  it("refuses payouts for sellers who are not eligible", async () => {
    const { orderId } = await seedConsignmentSale({});
    const [payout] = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    if (!payout) {
      throw new Error("payout not created");
    }
    await expect(
      Reflect.apply(adminPaySellerPayout, null, [
        { context: ownerContext, data: { payoutId: payout.id } },
      ])
    ).rejects.toThrow("not eligible for payment");
    expect(
      stripeCalls.filter((call) => call.path === "/transfers")
    ).toHaveLength(0);
  });

  it("returns a definitively rejected payout to eligible and retries ambiguous outcomes with the same idempotency key", async () => {
    await onboardAndEnableSeller();
    const { orderId } = await seedConsignmentSale({
      commissionPercent: 20,
      salePrice: 100,
    });
    const [payout] = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    if (!payout) {
      throw new Error("payout not created");
    }

    failNextTransfer = {
      code: "account_invalid",
      message: "Seller account cannot receive transfers",
      status: 400,
    };
    await expect(
      Reflect.apply(adminPaySellerPayout, null, [
        { context: ownerContext, data: { payoutId: payout.id } },
      ])
    ).rejects.toThrow("Seller account cannot receive transfers");
    const [afterReject] = await queryAll<{
      attempts: number;
      last_error: string;
      status: string;
    }>(
      "select attempts, last_error, status from connect_payouts where id = ?",
      payout.id
    );
    expect(afterReject).toMatchObject({
      attempts: 1,
      status: "eligible",
    });
    expect(afterReject?.last_error).toContain(
      "Seller account cannot receive transfers"
    );

    failNextTransfer = {
      message: "Stripe API unavailable",
      status: 500,
    };
    await expect(
      Reflect.apply(adminPaySellerPayout, null, [
        { context: ownerContext, data: { payoutId: payout.id } },
      ])
    ).rejects.toThrow("Stripe API unavailable");
    const [afterAmbiguous] = await queryAll<{
      last_error: string;
      status: string;
    }>(
      "select last_error, status from connect_payouts where id = ?",
      payout.id
    );
    expect(afterAmbiguous?.status).toBe("processing");
    expect(afterAmbiguous?.last_error).toContain("retry is idempotent");

    const retry = (await Reflect.apply(adminPaySellerPayout, null, [
      { context: ownerContext, data: { payoutId: payout.id } },
    ])) as {
      alreadyPaid: boolean;
      payout: { status: string };
    };
    expect(retry.alreadyPaid).toBe(false);
    expect(retry.payout.status).toBe("paid");
    const transferCalls = stripeCalls.filter(
      (call) => call.path === "/transfers"
    );
    expect(transferCalls).toHaveLength(3);
    const keys = new Set(
      transferCalls.map((call) => call.headers["Idempotency-Key"])
    );
    expect(keys.size).toBe(1);
  });

  it("flags processing payouts with partial refunds for manual review and blocks retry", async () => {
    await onboardAndEnableSeller();
    const { orderId } = await seedConsignmentSale({
      commissionPercent: 20,
      salePrice: 100,
    });
    const [payout] = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    if (!payout) {
      throw new Error("payout not created");
    }
    await database
      .update(schema.connectPayouts)
      .set({ status: "processing" })
      .where(eq(schema.connectPayouts.id, payout.id));
    await database
      .update(schema.orders)
      .set({ paymentStatus: "partially_refunded", refundedAmount: 25 })
      .where(eq(schema.orders.id, orderId));
    await applyRefundToSellerPayouts(database, orderId);
    const [row] = await queryAll<{
      status: string;
      status_reason: string;
    }>(
      "select status, status_reason from connect_payouts where id = ?",
      payout.id
    );
    expect(row?.status).toBe("processing");
    expect(row?.status_reason).toContain("manual review");

    await expect(
      Reflect.apply(adminPaySellerPayout, null, [
        { context: ownerContext, data: { payoutId: payout.id } },
      ])
    ).rejects.toThrow("manual review");
    expect(
      stripeCalls.filter((call) => call.path === "/transfers")
    ).toHaveLength(0);

    // When the in-flight transfer later settles, keep the manual-review flag
    // so the seller overpayment is not silently lost.
    const settled = await syncTransferPayoutFromStripe(
      database,
      {
        amount: 8000,
        id: "tr_partial_review",
        metadata: { payoutId: payout.id },
      },
      "transfer.created"
    );
    expect(settled?.status).toBe("paid");
    expect(settled?.statusReason).toContain("manual review");

    // A reversed payout is not promoted back to paid by a transfer webhook.
    await database
      .update(schema.connectPayouts)
      .set({ status: "reversed", statusReason: "Stripe transfer reversed" })
      .where(eq(schema.connectPayouts.id, payout.id));
    const stillReversed = await syncTransferPayoutFromStripe(
      database,
      {
        amount: 8000,
        id: "tr_partial_review",
        metadata: { payoutId: payout.id },
      },
      "transfer.created"
    );
    expect(stillReversed?.status).toBe("reversed");
  });

  it("reconciles transfer webhooks via metadata.payoutId when the transfer id was not saved", async () => {
    const { orderId } = await seedConsignmentSale({
      commissionPercent: 20,
      salePrice: 100,
    });
    const [payout] = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    if (!payout) {
      throw new Error("payout not created");
    }
    await database
      .update(schema.connectPayouts)
      .set({ status: "processing", stripeTransferId: null })
      .where(eq(schema.connectPayouts.id, payout.id));
    const synced = await syncTransferPayoutFromStripe(
      database,
      {
        amount: 8000,
        id: "tr_meta_1",
        metadata: { payoutId: payout.id },
      },
      "transfer.created"
    );
    expect(synced).toMatchObject({
      id: payout.id,
      status: "paid",
      stripeTransferId: "tr_meta_1",
    });
  });

  it("syncs payout state from transfer.created and transfer.reversed webhooks and rejects live events", async () => {
    await onboardAndEnableSeller();
    const { orderId } = await seedConsignmentSale({
      commissionPercent: 20,
      salePrice: 100,
    });
    const [payout] = await recordConsignmentPayoutsForOrderPaid(database, {
      id: orderId,
    });
    if (!payout) {
      throw new Error("payout not created");
    }
    await Reflect.apply(adminPaySellerPayout, null, [
      { context: ownerContext, data: { payoutId: payout.id } },
    ]);

    const transfer = {
      amount: 8000,
      amount_reversed: 0,
      currency: "usd",
      destination: "acct_test_1",
      id: "tr_test_1",
      object: "transfer",
    };
    // Reconcile a processing state via transfer.updated first.
    await database
      .update(schema.connectPayouts)
      .set({
        paidAt: null,
        status: "processing",
        stripeTransferId: "tr_test_1",
      })
      .where(eq(schema.connectPayouts.id, payout.id));
    const paidResponse = await deliverWebhook({
      data: { object: transfer },
      id: "evt_transfer_updated_1",
      type: "transfer.updated",
    });
    expect(paidResponse.status).toBe(200);
    const [afterPaid] = await queryAll<{ paid_at: number; status: string }>(
      "select paid_at, status from connect_payouts where id = ?",
      payout.id
    );
    expect(afterPaid?.status).toBe("paid");
    expect(afterPaid?.paid_at).toBeGreaterThan(0);

    const reversedResponse = await deliverWebhook({
      data: {
        object: {
          ...transfer,
          amount_reversed: 8000,
          reversed: true,
        },
      },
      id: "evt_transfer_reversed_1",
      type: "transfer.reversed",
    });
    expect(reversedResponse.status).toBe(200);
    const [afterReverse] = await queryAll<{
      status: string;
      status_reason: string;
    }>(
      "select status, status_reason from connect_payouts where id = ?",
      payout.id
    );
    expect(afterReverse).toMatchObject({
      status: "reversed",
      status_reason: "Stripe transfer reversed",
    });

    // Live-mode events are refused in test mode and never touch the ledger.
    const liveResponse = await deliverWebhook({
      data: { object: { ...transfer, id: "tr_live_should_not_apply" } },
      id: "evt_live_transfer_1",
      livemode: true,
      type: "transfer.created",
    });
    expect(liveResponse.status).toBe(400);
  });
});
