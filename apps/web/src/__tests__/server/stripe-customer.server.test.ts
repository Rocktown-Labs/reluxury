import { readFileSync, readdirSync } from "node:fs";

import {
  createStripePluginClient,
  ensureStripeCustomerForUser,
  isStripeCustomerSyncConfigured,
  isStripeWebhookConfigured,
  normalizeStripeCustomerId,
  provisionStripeCustomerSafely,
  resolveStripeCustomerForCheckout,
} from "@reluxury/auth/stripe";
import * as schema from "@reluxury/db/schema";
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

import { createOrder } from "@/functions/orders";
import { signStripeWebhookPayload, STRIPE_API_BASE } from "@/lib/stripe";

const hoisted = vi.hoisted(() => ({
  env: {
    BETTER_AUTH_URL: "https://pr-stripe.reluxury.shop",
    STRIPE_MODE: "test",
    STRIPE_SECRET_KEY: "sk_test_reluxury_customer_unit",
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
  readBusinessContact: vi.fn().mockRejectedValue(new Error("offline")),
}));

const TEST_KEY = hoisted.env.STRIPE_SECRET_KEY ?? "";
const WEBHOOK_SECRET = "whsec_reluxury_customer_unit";

interface CustomerRecord {
  deleted?: boolean;
  email: string;
  id: string;
  metadata: Record<string, string>;
  name?: string;
}

interface StripeCall {
  body: URLSearchParams | null;
  headers: Record<string, string>;
  method: string;
  path: string;
}

let database: ReturnType<typeof drizzle<typeof schema>>;
let mf: Miniflare;
let customers: Map<string, CustomerRecord>;
let idempotentCustomers: Map<string, string>;
let stripeCalls: StripeCall[];
let customerSequence: number;
let sessionSequence: number;
let failCreateAfterStore: boolean;

function resetStripeMock() {
  customers = new Map();
  idempotentCustomers = new Map();
  stripeCalls = [];
  customerSequence = 0;
  sessionSequence = 0;
  failCreateAfterStore = false;
}

function stripeJson(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function readHeaders(init?: RequestInit): Record<string, string> {
  const headers = init?.headers;
  if (!headers || Array.isArray(headers) || headers instanceof Headers) {
    if (headers instanceof Headers) {
      return Object.fromEntries(headers.entries());
    }
    return {};
  }
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key, String(value)])
  );
}

function parseMetadata(body: URLSearchParams): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const [key, value] of body.entries()) {
    const match = /^metadata\[(.+)\]$/.exec(key);
    if (match?.[1]) {
      metadata[match[1]] = value;
    }
  }
  return metadata;
}

// oxlint-disable-next-line eslint/complexity -- mock routes the Stripe endpoints used by this suite
async function stripeFetchMock(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const url = String(input);
  if (!url.startsWith(STRIPE_API_BASE)) {
    throw new Error(`Unexpected external fetch: ${url}`);
  }
  const parsed = new URL(url);
  const path = `${parsed.pathname.slice("/v1".length)}${parsed.search}`;
  const method = init?.method ?? "GET";
  const headers = readHeaders(init);
  const rawBody = init?.body ? String(init.body) : "";
  const body = rawBody ? new URLSearchParams(rawBody) : null;
  stripeCalls.push({ body, headers, method, path });

  if (method === "GET" && parsed.pathname === "/v1/customers/search") {
    const query = parsed.searchParams.get("query") ?? "";
    const userId = /metadata\["userId"\]:\s*"([^"]+)"/.exec(query)?.[1];
    const data = userId
      ? [...customers.values()].filter(
          (customer) =>
            customer.metadata.userId === userId &&
            customer.metadata.customerType !== "organization"
        )
      : [];
    return stripeJson({ data, object: "search_result" });
  }

  if (method === "POST" && parsed.pathname === "/v1/customers") {
    if (!body) {
      throw new Error("Missing customer body");
    }
    const idempotencyKey = headers["Idempotency-Key"];
    const existingId = idempotencyKey
      ? idempotentCustomers.get(idempotencyKey)
      : undefined;
    const existing = existingId ? customers.get(existingId) : undefined;
    if (existing) {
      return stripeJson(existing);
    }
    customerSequence += 1;
    const customer: CustomerRecord = {
      email: body.get("email") ?? "",
      id: `cus_test_${customerSequence}`,
      metadata: parseMetadata(body),
      name: body.get("name") ?? undefined,
    };
    customers.set(customer.id, customer);
    if (idempotencyKey) {
      idempotentCustomers.set(idempotencyKey, customer.id);
    }
    if (failCreateAfterStore) {
      failCreateAfterStore = false;
      throw new TypeError("network timeout after Stripe stored the customer");
    }
    return stripeJson(customer);
  }

  if (method === "GET" && parsed.pathname.startsWith("/v1/customers/")) {
    const id = decodeURIComponent(
      parsed.pathname.slice("/v1/customers/".length)
    );
    const customer = customers.get(id);
    if (!customer) {
      return stripeJson({ error: { message: "No such customer" } }, 404);
    }
    return stripeJson(customer);
  }

  if (method === "POST" && parsed.pathname === "/v1/checkout/sessions") {
    if (!body) {
      throw new Error("Missing checkout body");
    }
    const requestedCustomer = body.get("customer");
    if (requestedCustomer && !customers.has(requestedCustomer)) {
      return stripeJson(
        {
          error: {
            code: "resource_missing",
            message: "No such customer",
            type: "invalid_request_error",
          },
        },
        400
      );
    }
    sessionSequence += 1;
    const id = `cs_test_${sessionSequence}`;
    return stripeJson({
      expires_at: Number(body.get("expires_at")),
      id,
      object: "checkout.session",
      url: `https://checkout.stripe.com/c/pay/${id}`,
    });
  }

  throw new Error(`Unhandled Stripe request: ${method} ${path}`);
}

const fetchMock = vi.fn(stripeFetchMock);

async function run(sql: string, ...params: unknown[]) {
  const d1 = await mf.getD1Database("DB");
  return d1
    .prepare(sql)
    .bind(...params)
    .run();
}

async function queryAll<T>(sql: string, ...params: unknown[]): Promise<T[]> {
  const d1 = await mf.getD1Database("DB");
  const result = await d1
    .prepare(sql)
    .bind(...params)
    .all<Record<string, unknown>>();
  return (result.results ?? []) as T[];
}

async function seedUser(input: {
  email: string;
  id: string;
  name?: string;
  stripeCustomerId?: string | null;
}) {
  await run(
    "insert into user(id,name,email,stripe_customer_id) values(?,?,?,?)",
    input.id,
    input.name ?? "QA Shopper",
    input.email,
    input.stripeCustomerId ?? null
  );
}

function seedCustomer(customer: CustomerRecord) {
  customers.set(customer.id, customer);
}

async function addProductAndCart() {
  await run(
    "insert into categories(id,name,slug) values('cat-apparel','Apparel','apparel') on conflict do nothing"
  );
  await run(
    "insert into products(id,title,slug,price,quantity,category_id,is_active,created_at,updated_at) values('coat','Wool Coat','wool-coat',100,5,'cat-apparel',1,1,1)"
  );
  await run(
    "insert into cart_items(id,user_id,product_id,quantity,size,created_at,updated_at) values('cart-coat','buyer','coat',1,null,1,1)"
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
  resetStripeMock();
  fetchMock.mockClear();
  hoisted.env.BETTER_AUTH_URL = "https://pr-stripe.reluxury.shop";
  hoisted.env.STRIPE_MODE = "test";
  hoisted.env.STRIPE_SECRET_KEY = TEST_KEY;
  vi.stubGlobal("fetch", fetchMock);
  for (const table of [
    "notification_outbox",
    "payment_webhook_events",
    "order_refunds",
    "order_items",
    "event_registrations",
    "cart_items",
    "consignment_items",
    "orders",
    "products",
    "events",
    "categories",
    "user",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential fixture cleanup
    await run(`delete from ${table}`);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Better Auth Stripe plugin client safeguards", () => {
  it("never links customers by email and only searches by userId metadata", async () => {
    seedCustomer({
      email: "shopper@example.invalid",
      id: "cus_email_match",
      metadata: {},
    });
    seedCustomer({
      email: "other@example.invalid",
      id: "cus_user_owned",
      metadata: { customerType: "user", userId: "user-1" },
    });
    const client = createStripePluginClient();

    const iterated: CustomerRecord[] = [];
    for await (const customer of client.customers.list({
      email: "shopper@example.invalid",
      limit: 100,
    })) {
      iterated.push(customer);
    }
    expect(iterated).toEqual([]);

    const emailSearch = await client.customers.search({
      limit: 1,
      query:
        'email:"shopper@example.invalid" AND -metadata["customerType"]:"organization"',
    });
    expect(emailSearch.data).toEqual([]);
    expect(stripeCalls).toHaveLength(0);

    const owned = await client.customers.search({
      limit: 1,
      query: 'metadata["userId"]:"user-1" AND metadata["customerType"]:"user"',
    });
    expect(owned.data.map((customer) => customer.id)).toEqual([
      "cus_user_owned",
    ]);
    expect(stripeCalls).toHaveLength(1);
    expect(stripeCalls[0]?.path).toContain("/customers/search?");
  });

  it("creates customers idempotently per user id with metadata", async () => {
    const client = createStripePluginClient();
    const first = await client.customers.create({
      email: "buyer@example.invalid",
      metadata: { customerType: "user", userId: "user-1" },
      name: "QA Buyer",
    });
    const second = await client.customers.create({
      email: "buyer@example.invalid",
      metadata: { customerType: "user", userId: "user-1" },
      name: "QA Buyer",
    });
    expect(second.id).toBe(first.id);
    expect(customers.size).toBe(1);
    expect(stripeCalls).toHaveLength(2);
    const [createCall] = stripeCalls;
    expect(createCall?.method).toBe("POST");
    expect(createCall?.path).toBe("/customers");
    expect(createCall?.headers.Authorization).toBe(`Bearer ${TEST_KEY}`);
    expect(createCall?.headers["Idempotency-Key"]).toBe(
      "reluxury-stripe-customer-user-1"
    );
    expect(createCall?.body?.get("email")).toBe("buyer@example.invalid");
    expect(createCall?.body?.get("metadata[userId]")).toBe("user-1");
    expect(createCall?.body?.get("metadata[customerType]")).toBe("user");
  });

  it("verifies Stripe webhook signatures for the plugin webhook adapter", async () => {
    const client = createStripePluginClient();
    const payload = JSON.stringify({ id: "evt_test_1", type: "ping" });
    const signature = await signStripeWebhookPayload({
      payload,
      secret: WEBHOOK_SECRET,
    });
    await expect(
      client.webhooks.constructEventAsync(payload, signature, WEBHOOK_SECRET)
    ).resolves.toEqual({ id: "evt_test_1", type: "ping" });
    await expect(
      client.webhooks.constructEventAsync(payload, signature, "whsec_wrong")
    ).rejects.toThrow("Invalid Stripe webhook signature");
    const stale = await signStripeWebhookPayload({
      payload,
      secret: WEBHOOK_SECRET,
      timestamp: Math.floor(Date.now() / 1000) - 3600,
    });
    await expect(
      client.webhooks.constructEventAsync(payload, stale, WEBHOOK_SECRET)
    ).rejects.toThrow("Invalid Stripe webhook signature");
  });
});

describe("Stripe customer provisioning for existing and returning users", () => {
  it("trusts a stored Stripe customer id without any Stripe call", async () => {
    await seedUser({
      email: "stored@example.invalid",
      id: "user-stored",
      stripeCustomerId: "cus_stored",
    });
    const resolved = await resolveStripeCustomerForCheckout(
      database as unknown as Parameters<
        typeof resolveStripeCustomerForCheckout
      >[0],
      "user-stored"
    );
    expect(resolved).toBe("cus_stored");
    expect(stripeCalls).toHaveLength(0);
  });

  it("recovers a customer created before a failed link using metadata, not email", async () => {
    await seedUser({
      email: "retry@example.invalid",
      id: "user-retry",
    });
    failCreateAfterStore = true;
    const db = database as unknown as Parameters<
      typeof ensureStripeCustomerForUser
    >[0];
    const first = await ensureStripeCustomerForUser(db, {
      email: "retry@example.invalid",
      id: "user-retry",
      name: "Retry User",
    });
    expect(first).toBeNull();
    expect(customers.size).toBe(1);
    const [created] = customers.values();
    expect(created?.metadata).toEqual({
      customerType: "user",
      userId: "user-retry",
    });
    expect(created?.email).toBe("retry@example.invalid");
    expect(
      await queryAll(
        "select stripe_customer_id from user where id=?",
        "user-retry"
      )
    ).toEqual([{ stripe_customer_id: null }]);
    const createCallsAfterFailure = stripeCalls.filter(
      (call) => call.method === "POST" && call.path === "/customers"
    );
    expect(createCallsAfterFailure).toHaveLength(1);

    const retried = await resolveStripeCustomerForCheckout(db, "user-retry");
    expect(retried).toBe(created?.id);
    expect(
      await queryAll(
        "select stripe_customer_id from user where id=?",
        "user-retry"
      )
    ).toEqual([{ stripe_customer_id: created?.id }]);
    expect(
      stripeCalls.filter(
        (call) => call.method === "POST" && call.path === "/customers"
      )
    ).toHaveLength(1);
    const searchCalls = stripeCalls.filter((call) =>
      call.path.startsWith("/customers/search?")
    );
    expect(searchCalls.length).toBeGreaterThan(0);
    for (const call of searchCalls) {
      const query = new URL(
        `https://api.stripe.com/v1${call.path}`
      ).searchParams.get("query");
      expect(query).toContain('metadata["userId"]:"user-retry"');
      expect(query).not.toContain("email:");
    }
  });

  it("never links an existing customer that only matches by email", async () => {
    await seedUser({
      email: "shared@example.invalid",
      id: "user-shared",
      name: "Shared Inbox",
    });
    seedCustomer({
      email: "shared@example.invalid",
      id: "cus_unowned_email_match",
      metadata: {},
      name: "Someone Else",
    });
    const db = database as unknown as Parameters<
      typeof ensureStripeCustomerForUser
    >[0];
    const linked = await ensureStripeCustomerForUser(db, {
      email: "shared@example.invalid",
      id: "user-shared",
      name: "Shared Inbox",
    });
    expect(linked).toBeTruthy();
    expect(linked).not.toBe("cus_unowned_email_match");
    const created = linked ? customers.get(linked) : undefined;
    expect(created?.metadata).toEqual({
      customerType: "user",
      userId: "user-shared",
    });
    expect(customers.get("cus_unowned_email_match")).toBeDefined();
    expect(
      await queryAll(
        "select stripe_customer_id from user where id=?",
        "user-shared"
      )
    ).toEqual([{ stripe_customer_id: linked }]);
  });

  it("deduplicates concurrent provisioning attempts and reuses the stored id", async () => {
    await seedUser({ email: "parallel@example.invalid", id: "user-parallel" });
    const db = database as unknown as Parameters<
      typeof ensureStripeCustomerForUser
    >[0];
    const user = { email: "parallel@example.invalid", id: "user-parallel" };
    const [first, second] = await Promise.all([
      ensureStripeCustomerForUser(db, user),
      ensureStripeCustomerForUser(db, user),
    ]);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(customers.size).toBe(1);
    expect(
      await queryAll(
        "select stripe_customer_id from user where id=?",
        "user-parallel"
      )
    ).toEqual([{ stripe_customer_id: first }]);
    const concurrentCreates = stripeCalls.filter(
      (call) => call.method === "POST" && call.path === "/customers"
    );
    expect(concurrentCreates.length).toBeGreaterThanOrEqual(1);
    for (const call of concurrentCreates) {
      expect(call.headers["Idempotency-Key"]).toBe(
        "reluxury-stripe-customer-user-parallel"
      );
    }

    const callsBeforeThird = stripeCalls.length;
    const third = await ensureStripeCustomerForUser(db, user);
    expect(third).toBe(first);
    expect(stripeCalls).toHaveLength(callsBeforeThird);
  });

  it("stays disabled outside the matching Stripe test or live stage", async () => {
    await seedUser({ email: "guard@example.invalid", id: "user-guard" });
    const db = database as unknown as Parameters<
      typeof ensureStripeCustomerForUser
    >[0];
    hoisted.env.STRIPE_SECRET_KEY = "";
    expect(isStripeCustomerSyncConfigured()).toBe(false);
    await expect(
      ensureStripeCustomerForUser(db, {
        email: "guard@example.invalid",
        id: "user-guard",
      })
    ).resolves.toBeNull();

    hoisted.env.STRIPE_SECRET_KEY = "sk_live_never_use_in_tests";
    hoisted.env.STRIPE_MODE = "test";
    expect(isStripeCustomerSyncConfigured()).toBe(false);
    await expect(
      ensureStripeCustomerForUser(db, {
        email: "guard@example.invalid",
        id: "user-guard",
      })
    ).resolves.toBeNull();

    hoisted.env.STRIPE_SECRET_KEY = TEST_KEY;
    hoisted.env.STRIPE_MODE = "live";
    expect(isStripeCustomerSyncConfigured()).toBe(false);
    await expect(
      provisionStripeCustomerSafely(db, {
        email: "guard@example.invalid",
        id: "user-guard",
      })
    ).resolves.toBeUndefined();
    expect(stripeCalls).toHaveLength(0);
    expect(normalizeStripeCustomerId(" not-a-customer ")).toBeNull();
    expect(normalizeStripeCustomerId(" cus_valid_123 ")).toBe("cus_valid_123");
    expect(isStripeWebhookConfigured()).toBe(false);
    hoisted.env.STRIPE_WEBHOOK_SECRET = "whsec_reluxury_customer_unit";
    expect(isStripeWebhookConfigured()).toBe(true);
    delete hoisted.env.STRIPE_WEBHOOK_SECRET;
  });
});

describe("Checkout customer selection", () => {
  it("provisions and reuses the stored customer for signed-in checkout", async () => {
    await seedUser({ email: "buyer@example.invalid", id: "buyer" });
    await addProductAndCart();

    const placed = (await Reflect.apply(createOrder, null, [
      {
        context: { session: { user: { id: "buyer" } } },
        data: {
          checkoutKey: crypto.randomUUID(),
          deliveryMethod: "pickup",
          email: "buyer@example.invalid",
          name: "QA Buyer",
        },
      },
    ])) as { checkoutUrl?: string; orderId: string };

    expect(placed.checkoutUrl).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_1"
    );
    const stored = await queryAll<{ stripe_customer_id: string }>(
      "select stripe_customer_id from user where id='buyer'"
    );
    expect(stored).toEqual([{ stripe_customer_id: "cus_test_1" }]);

    const firstSessionCall = stripeCalls.find(
      (call) => call.method === "POST" && call.path === "/checkout/sessions"
    );
    expect(firstSessionCall?.body?.get("customer")).toBe("cus_test_1");
    expect(firstSessionCall?.body?.get("customer_email")).toBeNull();

    const callsAfterFirst = stripeCalls.length;
    const second = (await Reflect.apply(createOrder, null, [
      {
        context: { session: { user: { id: "buyer" } } },
        data: {
          checkoutKey: crypto.randomUUID(),
          deliveryMethod: "pickup",
          email: "buyer@example.invalid",
          name: "QA Buyer",
        },
      },
    ])) as { checkoutUrl?: string; orderId: string };
    expect(second.orderId).not.toBe(placed.orderId);
    expect(second.checkoutUrl).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_2"
    );
    const newCalls = stripeCalls.slice(callsAfterFirst);
    expect(
      newCalls.filter((call) => call.path.startsWith("/customers"))
    ).toHaveLength(0);
    const secondSessionCall = newCalls.find(
      (call) => call.method === "POST" && call.path === "/checkout/sessions"
    );
    expect(secondSessionCall?.body?.get("customer")).toBe("cus_test_1");
    expect(secondSessionCall?.body?.get("customer_email")).toBeNull();
    expect(
      stripeCalls.filter(
        (call) => call.method === "POST" && call.path === "/customers"
      )
    ).toHaveLength(1);
  });

  it("clears a stale stored customer and retries checkout with the checkout email", async () => {
    await seedUser({
      email: "stale@example.invalid",
      id: "buyer",
      stripeCustomerId: "cus_deleted_in_stripe",
    });
    await addProductAndCart();
    const first = (await Reflect.apply(createOrder, null, [
      {
        context: { session: { user: { id: "buyer" } } },
        data: {
          checkoutKey: crypto.randomUUID(),
          deliveryMethod: "pickup",
          email: "buyer@example.invalid",
          name: "QA Buyer",
        },
      },
    ])) as { checkoutUrl?: string; orderId: string };
    expect(first.checkoutUrl).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_1"
    );
    expect(
      await queryAll("select stripe_customer_id from user where id='buyer'")
    ).toEqual([{ stripe_customer_id: null }]);
    const sessionCalls = stripeCalls.filter(
      (stripeCall) =>
        stripeCall.method === "POST" && stripeCall.path === "/checkout/sessions"
    );
    expect(sessionCalls).toHaveLength(2);
    expect(sessionCalls[0]?.body?.get("customer")).toBe(
      "cus_deleted_in_stripe"
    );
    expect(sessionCalls[0]?.body?.get("customer_email")).toBeNull();
    expect(sessionCalls[1]?.body?.get("customer")).toBeNull();
    expect(sessionCalls[1]?.body?.get("customer_email")).toBe(
      "buyer@example.invalid"
    );
    // Stripe rejects replaying an idempotency key with different parameters,
    // so the email-only fallback must use a distinct key.
    expect(sessionCalls[1]?.headers["Idempotency-Key"]).toBe(
      `${sessionCalls[0]?.headers["Idempotency-Key"]}:no-customer`
    );
    expect(
      stripeCalls.filter((stripeCall) => stripeCall.path === "/customers")
    ).toHaveLength(0);

    // The next signed-in checkout provisions a fresh customer and stores it.
    await run(
      "insert into cart_items(id,user_id,product_id,quantity,size,created_at,updated_at) values('cart-coat-2','buyer','coat',1,'M',1,1)"
    );
    const second = (await Reflect.apply(createOrder, null, [
      {
        context: { session: { user: { id: "buyer" } } },
        data: {
          checkoutKey: crypto.randomUUID(),
          deliveryMethod: "pickup",
          email: "buyer@example.invalid",
          name: "QA Buyer",
        },
      },
    ])) as { checkoutUrl?: string; orderId: string };
    expect(second.orderId).not.toBe(first.orderId);
    expect(
      await queryAll("select stripe_customer_id from user where id='buyer'")
    ).toEqual([{ stripe_customer_id: "cus_test_1" }]);
    const lastSession = stripeCalls.findLast(
      (stripeCall) =>
        stripeCall.method === "POST" && stripeCall.path === "/checkout/sessions"
    );
    expect(lastSession?.body?.get("customer")).toBe("cus_test_1");
    expect(lastSession?.body?.get("customer_email")).toBeNull();
  });

  it("keeps guest checkout on customer_email without touching Stripe customers", async () => {
    await run(
      "insert into categories(id,name,slug) values('cat-apparel','Apparel','apparel') on conflict do nothing"
    );
    await run(
      "insert into products(id,title,slug,price,quantity,category_id,is_active,created_at,updated_at) values('coat','Wool Coat','wool-coat',100,5,'cat-apparel',1,1,1)"
    );
    const placed = (await Reflect.apply(createOrder, null, [
      {
        context: { session: null },
        data: {
          checkoutKey: crypto.randomUUID(),
          deliveryMethod: "pickup",
          email: "guest@example.invalid",
          guestItems: [{ productId: "coat", quantity: 1 }],
          name: "Guest Buyer",
        },
      },
    ])) as { checkoutUrl?: string; orderId: string };
    expect(placed.checkoutUrl).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_1"
    );
    const customerCalls = stripeCalls.filter((stripeCall) =>
      stripeCall.path.startsWith("/customers")
    );
    expect(customerCalls).toHaveLength(0);
    const sessionCall = stripeCalls.find(
      (stripeCall) =>
        stripeCall.method === "POST" && stripeCall.path === "/checkout/sessions"
    );
    expect(sessionCall?.body?.get("customer")).toBeNull();
    expect(sessionCall?.body?.get("customer_email")).toBe(
      "guest@example.invalid"
    );
  });
});
