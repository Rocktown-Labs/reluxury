/* oxlint-disable complexity */
import { readFileSync, readdirSync } from "node:fs";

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

import {
  adminSaveMembershipPlan,
  adminSaveWorkshopBundle,
  bookWorkshopWithCredit,
  getWorkshopOffers,
} from "@/functions/memberships";
import { startBundleCheckout } from "@/functions/orders";
import { handleStripeWebhook } from "@/functions/stripe-webhook";
import {
  apportionCents,
  bundleSpots,
  invoiceMetadata,
  invoiceSubscriptionId,
  parsePerks,
  subscriptionSnapshot,
} from "@/lib/memberships";
import { signStripeWebhookPayload, STRIPE_API_BASE } from "@/lib/stripe";
import {
  fromStudioInput,
  studioDateInput,
  studioTimeInput,
  timeRange,
} from "@/lib/workshop-display";

const hoisted = vi.hoisted(() => ({
  env: {
    ADMIN_EMAILS: "admin@example.invalid",
    BETTER_AUTH_URL: "https://pr-1.reluxury.shop",
    STRIPE_SECRET_KEY: "sk_test_reluxury_integration_key",
    STRIPE_WEBHOOK_SECRET: "whsec_reluxury_integration",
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

let database: ReturnType<typeof drizzle<typeof schema>>;
let mf: Miniflare;

interface StripeCall {
  body: URLSearchParams | null;
  key: string | null;
  method: string;
  path: string;
}
let stripeCalls: StripeCall[] = [];
let sequence = 0;
const prices = new Map<string, Record<string, unknown>>();

function stripeJson(body: unknown, status = 200) {
  return Response.json(body, { status });
}

const fetchMock = vi.fn(
  // oxlint-disable-next-line require-await
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(STRIPE_API_BASE)) {
      throw new Error(`Unexpected external fetch: ${url}`);
    }
    const path = url.slice(STRIPE_API_BASE.length);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? new URLSearchParams(String(init.body)) : null;
    stripeCalls.push({
      body,
      key: headers["Idempotency-Key"] ?? null,
      method,
      path,
    });
    sequence += 1;
    if (method === "POST" && path === "/checkout/sessions") {
      let total = 0;
      for (let index = 0; index < 20; index += 1) {
        const amount = body?.get(
          `line_items[${index}][price_data][unit_amount]`
        );
        if (amount === null || amount === undefined) {
          break;
        }
        total +=
          Number(amount) * Number(body?.get(`line_items[${index}][quantity]`));
      }
      return stripeJson({
        amount_total: total,
        expires_at: Math.floor(Date.now() / 1000) + 1900,
        id: `cs_test_${sequence}`,
        metadata: {},
        payment_intent: null,
        payment_status: "unpaid",
        status: "open",
        url: `https://checkout.stripe.com/c/pay/cs_test_${sequence}`,
      });
    }
    if (method === "POST" && path === "/products") {
      return stripeJson({ id: `prod_test_${sequence}` });
    }
    if (method === "POST" && path.startsWith("/products/")) {
      return stripeJson({ id: decodeURIComponent(path.slice(10)) });
    }
    if (method === "POST" && path === "/prices") {
      const price = {
        id: `price_test_${sequence}`,
        product: body?.get("product"),
        recurring: { interval: body?.get("recurring[interval]") },
        unit_amount: Number(body?.get("unit_amount")),
      };
      prices.set(price.id, price);
      return stripeJson(price);
    }
    const priceMatch = /^\/prices\/([^/]+)$/.exec(path);
    if (priceMatch) {
      const price = prices.get(decodeURIComponent(priceMatch[1] ?? ""));
      if (!price) {
        return stripeJson({ error: { message: "No such price" } }, 404);
      }
      if (method === "POST") {
        price.active = body?.get("active") !== "false";
      }
      return stripeJson(price);
    }
    throw new Error(`Unhandled Stripe request: ${method} ${path}`);
  }
);

function sessionContext(id: string, role = "user") {
  return {
    session: {
      staff:
        role === "admin"
          ? {
              id: "staff-row",
              isActive: true,
              permissions: [],
              role: "admin" as const,
              title: null,
            }
          : null,
      user: {
        email: `${id}@example.invalid`,
        emailVerified: true,
        id,
        name: "QA Member",
        role,
      },
    },
  };
}

function call<T>(fn: unknown, context: unknown, data?: unknown): Promise<T> {
  return Reflect.apply(fn as (...args: unknown[]) => Promise<T>, null, [
    { context, data },
  ]);
}

function run(sql: string, ...params: unknown[]) {
  const client = database.$client as unknown as {
    prepare: (query: string) => {
      bind: (...values: unknown[]) => { run: () => Promise<unknown> };
      run: () => Promise<unknown>;
    };
  };
  return params.length > 0
    ? client
        .prepare(sql)
        .bind(...params)
        .run()
    : client.prepare(sql).run();
}

async function queryAll<T>(sql: string, ...params: unknown[]): Promise<T[]> {
  const client = database.$client as unknown as {
    prepare: (query: string) => {
      all: () => Promise<{ results: T[] }>;
      bind: (...values: unknown[]) => { all: () => Promise<{ results: T[] }> };
    };
  };
  const prepared = client.prepare(sql);
  const result = await (params.length > 0
    ? prepared.bind(...params).all()
    : prepared.all());
  return result.results;
}

async function seedUser(id: string) {
  await run(
    "insert into user(id,name,email,stripe_customer_id) values(?,?,?,?)",
    id,
    "QA Member",
    `${id}@example.invalid`,
    `cus_${id}`
  );
}

async function seedWorkshop(id: string, capacity: number, dayOffset = 0) {
  const start = Date.parse("2100-01-09T16:00:00.000Z") + dayOffset * 86_400_000;
  await run(
    "insert into categories(id,name,slug) values('cat-workshops','Workshops','workshops') on conflict do nothing"
  );
  await run(
    "insert into events(id,title,slug,start_date,end_date,price,capacity,is_active,created_at,updated_at,location,instructor) values(?,?,?,?,?,?,?,1,1,1,'ReLuxury Studio','Tim Camper')",
    id,
    `Workshop ${id}`,
    `workshop-${id}`,
    start,
    start + 7_200_000,
    37.5,
    capacity
  );
  await run(
    "insert into products(id,title,slug,price,quantity,category_id,is_active,created_at,updated_at) values(?,?,?,?,?,'cat-workshops',1,1,1)",
    id,
    `Workshop ${id}`,
    `product-${id}`,
    37.5,
    capacity
  );
}

async function deliver(event: Record<string, unknown>) {
  const payload = JSON.stringify({ livemode: false, ...event });
  const signature = await signStripeWebhookPayload({
    payload,
    secret: hoisted.env.STRIPE_WEBHOOK_SECRET ?? "",
  });
  return handleStripeWebhook(
    new Request("https://pr-1.reluxury.shop/api/webhooks/stripe", {
      body: payload,
      headers: {
        "content-type": "application/json",
        "stripe-signature": signature,
      },
      method: "POST",
    })
  );
}

const admin = sessionContext("staff", "admin");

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
        // oxlint-disable-next-line no-await-in-loop -- ordered migrations
        await d1.prepare(statement).run();
      }
    }
  }
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  stripeCalls = [];
  prices.clear();
  vi.stubGlobal("fetch", fetchMock);
  for (const table of [
    "membership_credit_ledger",
    "member_subscriptions",
    "payment_webhook_events",
    "notification_outbox",
    "workshop_bundle_items",
    "workshop_bundles",
    "order_items",
    "event_registrations",
    "cart_items",
    "orders",
    "products",
    "events",
    "user",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential fixture cleanup
    await run(`delete from ${table}`);
  }
  await run(
    "update membership_plans set stripe_price_id=null, stripe_product_id=null"
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("membership helpers", () => {
  it("apportions bundle cents exactly", () => {
    expect(apportionCents(7500, 2)).toStrictEqual([3750, 3750]);
    expect(apportionCents(10_000, 3)).toStrictEqual([3333, 3333, 3334]);
    expect(apportionCents(10_000, 3).reduce((a, b) => a + b, 0)).toBe(10_000);
    expect(() => apportionCents(100, 0)).toThrow("Invalid part count");
  });

  it("limits bundle spots to the fullest workshop", () => {
    expect(bundleSpots([10, 4, 7])).toBe(4);
    expect(bundleSpots([null, 3])).toBe(3);
    expect(bundleSpots([null, null])).toBeNull();
    expect(bundleSpots([])).toBe(0);
  });

  it("reads and writes admin times in studio time across DST", () => {
    const winter = fromStudioInput("2027-01-09", "10:00");
    expect(winter.toISOString()).toBe("2027-01-09T16:00:00.000Z");
    const summer = fromStudioInput("2027-07-10", "10:00");
    expect(summer.toISOString()).toBe("2027-07-10T15:00:00.000Z");
    expect(studioDateInput(winter)).toBe("2027-01-09");
    expect(studioTimeInput(summer)).toBe("10:00");
    expect(timeRange(winter, fromStudioInput("2027-01-10", "14:00"))).toBe(
      "10:00 AM – Jan 10 2:00 PM"
    );
  });

  it("parses perks defensively", () => {
    expect(parsePerks('["fabric","priority","bogus"]')).toStrictEqual([
      "fabric",
      "priority",
    ]);
    expect(parsePerks("not json")).toStrictEqual([]);
  });

  it("reads subscription ids and periods across Stripe API versions", () => {
    expect(invoiceSubscriptionId({ subscription: "sub_old" })).toBe("sub_old");
    const modern = {
      parent: {
        subscription_details: {
          metadata: { kind: "membership", userId: "u1" },
          subscription: "sub_new",
        },
      },
    };
    expect(invoiceSubscriptionId(modern)).toBe("sub_new");
    expect(invoiceMetadata(modern)).toMatchObject({ userId: "u1" });
    const snapshot = subscriptionSnapshot({
      items: {
        data: [
          {
            current_period_end: 200,
            current_period_start: 100,
            price: { id: "price_1" },
          },
        ],
      },
      status: "active",
    });
    expect(snapshot.priceId).toBe("price_1");
    expect(snapshot.start?.getTime()).toBe(100_000);
    expect(snapshot.end?.getTime()).toBe(200_000);
  });
});

describe("one-time workshop bundles", () => {
  it("reserves a seat in every workshop and confirms them all on payment", async () => {
    await seedUser("buyer");
    await seedWorkshop("w1", 10);
    await seedWorkshop("w2", 10, 14);
    const { id: bundleId } = await call<{ id: string }>(
      adminSaveWorkshopBundle,
      admin,
      { eventIds: ["w1", "w2"], price: 75, title: "Two-Class Pass" }
    );

    const offers = await call<{
      bundles: { id: string; spots: number | null }[];
    }>(getWorkshopOffers, {});
    expect(offers.bundles).toHaveLength(1);
    expect(offers.bundles[0]?.spots).toBe(10);

    const result = await call<{ checkoutUrl?: string; orderId: string }>(
      startBundleCheckout,
      sessionContext("buyer"),
      { bundleId, checkoutKey: crypto.randomUUID() }
    );
    expect(result.checkoutUrl).toContain("checkout.stripe.com");

    // Backing out of Stripe and clicking again resumes the held seats.
    const again = await call<{ orderId: string }>(
      startBundleCheckout,
      sessionContext("buyer"),
      { bundleId, checkoutKey: crypto.randomUUID() }
    );
    expect(again.orderId).toBe(result.orderId);
    const sessionCall = stripeCalls.find(
      (entry) => entry.path === "/checkout/sessions"
    );
    expect(sessionCall?.body?.get("mode")).toBe("payment");

    const order = await database.query.orders.findFirst();
    expect(order?.bundleId).toBe(bundleId);
    expect(order?.total).toBe(75);
    const pending = await queryAll<{ event_id: string; status: string }>(
      "select event_id, status from event_registrations order by event_id"
    );
    expect(pending).toStrictEqual([
      { event_id: "w1", status: "pending_payment" },
      { event_id: "w2", status: "pending_payment" },
    ]);
    const stock = await queryAll<{ quantity: number }>(
      "select quantity from products order by id"
    );
    expect(stock.map((row) => row.quantity)).toStrictEqual([9, 9]);

    const response = await deliver({
      data: {
        object: {
          amount_total: 7500,
          id: "cs_paid",
          metadata: { orderId: result.orderId },
          mode: "payment",
          object: "checkout.session",
          payment_status: "paid",
        },
      },
      id: "evt_bundle_paid",
      type: "checkout.session.completed",
    });
    expect(response.status).toBe(200);
    const confirmed = await queryAll<{
      payment_status: string;
      status: string;
    }>("select status, payment_status from event_registrations");
    expect(confirmed).toStrictEqual([
      { payment_status: "paid", status: "registered" },
      { payment_status: "paid", status: "registered" },
    ]);
  });

  it("holds no seats at all when one workshop is full and never refills the cart", async () => {
    await seedUser("buyer");
    await seedUser("other");
    await seedWorkshop("w1", 10);
    await seedWorkshop("w2", 1, 14);
    await run(
      "insert into event_registrations(id,event_id,user_id,status,payment_status,seats) values('r-full','w2','other','registered','paid',1)"
    );
    const { id: bundleId } = await call<{ id: string }>(
      adminSaveWorkshopBundle,
      admin,
      { eventIds: ["w1", "w2"], price: 75, title: "Two-Class Pass" }
    );
    await expect(
      call(startBundleCheckout, sessionContext("buyer"), {
        bundleId,
        checkoutKey: crypto.randomUUID(),
      })
    ).rejects.toThrow("full");
    const seats = await queryAll<{ id: string }>(
      "select id from event_registrations where user_id='buyer'"
    );
    expect(seats).toHaveLength(0);

    await run("delete from event_registrations where id='r-full'");
    const result = await call<{ orderId: string }>(
      startBundleCheckout,
      sessionContext("buyer"),
      { bundleId, checkoutKey: crypto.randomUUID() }
    );
    await deliver({
      data: {
        object: {
          id: "cs_expired",
          metadata: { orderId: result.orderId },
          object: "checkout.session",
        },
      },
      id: "evt_bundle_expired",
      type: "checkout.session.expired",
    });
    const released = await queryAll<{ status: string }>(
      "select status from event_registrations where user_id='buyer'"
    );
    expect(released.every((row) => row.status === "cancelled")).toBe(true);
    const cart = await queryAll<{ id: string }>("select id from cart_items");
    expect(cart).toHaveLength(0);
  });
});

function invoice(id: string, reason = "subscription_cycle") {
  return {
    data: {
      object: {
        billing_reason: reason,
        id,
        lines: { data: [{ period: { end: 2_000_000, start: 1_000_000 } }] },
        object: "invoice",
        parent: {
          subscription_details: {
            metadata: {
              kind: "membership",
              planId: "plan-basic",
              userId: "member",
            },
            subscription: "sub_member",
          },
        },
      },
    },
    id: `evt_${id}`,
    type: "invoice.paid",
  };
}

describe("monthly credit memberships", () => {
  it("grants credits once per invoice and books seats atomically", async () => {
    await seedUser("member");
    await seedWorkshop("w1", 10);
    await seedWorkshop("w2", 10, 7);
    await seedWorkshop("w3", 10, 14);

    const created = await deliver(invoice("in_1", "subscription_create"));
    expect(created.status).toBe(200);
    // Stripe retry of the same invoice under a new event id.
    await deliver({
      ...invoice("in_1", "subscription_create"),
      id: "evt_retry",
    });
    await deliver(invoice("in_proration", "subscription_update"));

    const [subscription] = await queryAll<{ plan_id: string; status: string }>(
      "select status, plan_id from member_subscriptions"
    );
    expect(subscription).toStrictEqual({
      plan_id: "plan-basic",
      status: "active",
    });
    const grants = await queryAll<{ delta: number }>(
      "select delta from membership_credit_ledger"
    );
    expect(grants).toStrictEqual([{ delta: 2 }]);

    const member = sessionContext("member");
    // A double click books one seat and spends one credit.
    const doubleClick = await Promise.allSettled([
      call(bookWorkshopWithCredit, member, { eventId: "w1" }),
      call(bookWorkshopWithCredit, member, { eventId: "w1" }),
    ]);
    const outcomes = doubleClick.map((entry) => entry.status);
    expect(outcomes.filter((status) => status === "fulfilled")).toHaveLength(1);
    await expect(
      call(bookWorkshopWithCredit, member, { eventId: "w1" })
    ).rejects.toThrow("already have a seat");
    await expect(
      call(bookWorkshopWithCredit, member, { eventId: "w2" })
    ).resolves.toMatchObject({ credits: 0 });
    await expect(
      call(bookWorkshopWithCredit, member, { eventId: "w3" })
    ).rejects.toThrow("no credits left");
    const seats = await queryAll<{ event_id: string; status: string }>(
      "select event_id, status from event_registrations order by event_id"
    );
    expect(seats).toStrictEqual([
      { event_id: "w1", status: "registered" },
      { event_id: "w2", status: "registered" },
    ]);

    await deliver({
      data: {
        object: {
          id: "sub_member",
          metadata: { kind: "membership", userId: "member" },
          object: "subscription",
          status: "canceled",
        },
      },
      id: "evt_sub_deleted",
      type: "customer.subscription.deleted",
    });
    // A late renewal invoice must not revive the canceled membership.
    await deliver(invoice("in_2"));
    await expect(
      call(bookWorkshopWithCredit, member, { eventId: "w3" })
    ).rejects.toThrow("active membership is required");
  });

  it("syncs plans to a monthly recurring Stripe price and rotates it on price changes", async () => {
    const first = await call<{ stripeSynced: boolean }>(
      adminSaveMembershipPlan,
      admin,
      {
        creditsPerMonth: 2,
        featured: false,
        id: "plan-basic",
        monthlyPrice: 75,
        name: "Basic",
        perks: ["fabric"],
      }
    );
    expect(first.stripeSynced).toBe(true);
    const priceCall = stripeCalls.find(
      (entry) => entry.method === "POST" && entry.path === "/prices"
    );
    expect(priceCall?.body?.get("recurring[interval]")).toBe("month");
    expect(priceCall?.body?.get("unit_amount")).toBe("7500");
    const [before] = await queryAll<{ stripe_price_id: string }>(
      "select stripe_price_id from membership_plans where id='plan-basic'"
    );

    stripeCalls = [];
    await call(adminSaveMembershipPlan, admin, {
      creditsPerMonth: 2,
      featured: false,
      id: "plan-basic",
      monthlyPrice: 80,
      name: "Basic",
      perks: ["fabric"],
    });
    const [after] = await queryAll<{ stripe_price_id: string }>(
      "select stripe_price_id from membership_plans where id='plan-basic'"
    );
    expect(after?.stripe_price_id).not.toBe(before?.stripe_price_id);
    expect(prices.get(before?.stripe_price_id ?? "")?.active).toBe(false);
    expect(
      stripeCalls.some(
        (entry) => entry.path === "/prices" && entry.method === "POST"
      )
    ).toBe(true);
  });
});
