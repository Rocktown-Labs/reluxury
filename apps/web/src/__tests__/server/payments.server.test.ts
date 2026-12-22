/* oxlint-disable complexity, unicorn/no-await-expression-member */
import { readFileSync, readdirSync } from "node:fs";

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

import { createOrder } from "@/functions/orders";
import {
  adminRefundOrder,
  cancelCheckout,
  getCheckoutOrderStatus,
  syncCheckoutSession,
} from "@/functions/payments";
import { handleStripeWebhook } from "@/functions/stripe-webhook";
import { auditAction } from "@/lib/audit";
import type { AppDb } from "@/lib/db";
import {
  markOrderPaid,
  releaseExpiredOrderReservations,
  releaseOrderReservation,
} from "@/lib/payments";
import {
  isTerminalRefundError,
  refundErrorDisplayMessage,
} from "@/lib/refund-errors";
import { signStripeWebhookPayload, STRIPE_API_BASE } from "@/lib/stripe";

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

const TEST_KEY = hoisted.env.STRIPE_SECRET_KEY ?? "";
const WEBHOOK_SECRET = hoisted.env.STRIPE_WEBHOOK_SECRET ?? "";
const STRIPE_HEADERS_KEY = "Idempotency-Key";

let database: ReturnType<typeof drizzle<typeof schema>>;
let mf: Miniflare;

interface StripeCall {
  body: URLSearchParams | null;
  headers: Record<string, string>;
  method: string;
  path: string;
}

interface StripeSession {
  amount_total: number;
  client_reference_id?: string | null;
  expires_at: number;
  id: string;
  metadata: Record<string, string>;
  object: string;
  payment_intent: string | null;
  payment_status: "no_payment_required" | "paid" | "unpaid";
  status: "complete" | "expired" | "open";
  url: string;
}

let stripeCalls: StripeCall[] = [];
let sessions: Map<string, StripeSession>;
let idempotentSessions: Map<string, StripeSession>;
let idempotentRefunds: Map<string, Record<string, unknown>>;
let refundsById: Map<string, Record<string, unknown>>;
let nextSessionError: { message: string; status: number } | null;
let nextExpireError: { message: string; status: number } | null;
let nextRefundError: {
  code?: string;
  message: string;
  status: number;
  type?: string;
} | null;
let sessionSequence: number;
let refundSequence: number;

function resetStripeMockState() {
  stripeCalls = [];
  sessions = new Map();
  idempotentSessions = new Map();
  idempotentRefunds = new Map();
  refundsById = new Map();
  nextSessionError = null;
  nextExpireError = null;
  nextRefundError = null;
  sessionSequence = 0;
  refundSequence = 0;
}

function readStripeHeaders(init?: RequestInit): Record<string, string> {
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

function parsedLineItems(body: URLSearchParams) {
  const items: {
    quantity: number;
    title: string;
    unitAmountCents: number;
  }[] = [];
  for (let index = 0; index < 20; index += 1) {
    const name = body.get(
      `line_items[${index}][price_data][product_data][name]`
    );
    if (name === null) {
      break;
    }
    items.push({
      quantity: Number(body.get(`line_items[${index}][quantity]`)),
      title: name,
      unitAmountCents: Number(
        body.get(`line_items[${index}][price_data][unit_amount]`)
      ),
    });
  }
  return items;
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
  const headers = readStripeHeaders(init);
  const rawBody = init?.body ? String(init.body) : "";
  const body = rawBody ? new URLSearchParams(rawBody) : null;
  stripeCalls.push({ body, headers, method, path });

  if (method === "POST" && path === "/checkout/sessions") {
    const idempotencyKey = headers[STRIPE_HEADERS_KEY] ?? "";
    const existing = idempotentSessions.get(idempotencyKey);
    if (existing) {
      return stripeJson(existing);
    }
    if (nextSessionError) {
      const error = nextSessionError;
      nextSessionError = null;
      return stripeJson({ error: { message: error.message } }, error.status);
    }
    if (!body) {
      throw new Error("Missing checkout session body");
    }
    sessionSequence += 1;
    const id = `cs_test_${sessionSequence}`;
    const orderId = body.get("metadata[orderId]") ?? "";
    const lineItems = parsedLineItems(body);
    const total = lineItems.reduce(
      (sum, item) => sum + item.unitAmountCents * item.quantity,
      0
    );
    const session: StripeSession = {
      amount_total: total,
      client_reference_id: body.get("client_reference_id"),
      expires_at: Number(body.get("expires_at")),
      id,
      metadata: { orderId },
      object: "checkout.session",
      payment_intent: null,
      payment_status: "unpaid",
      status: "open",
      url: `https://checkout.stripe.com/c/pay/${id}`,
    };
    sessions.set(id, session);
    idempotentSessions.set(idempotencyKey, session);
    return stripeJson(session);
  }

  const sessionMatch = /^\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(path);
  if (sessionMatch) {
    const sessionId = decodeURIComponent(sessionMatch[1] ?? "");
    const isExpire = Boolean(sessionMatch[2]);
    const session = sessions.get(sessionId);
    if (!session) {
      return stripeJson(
        { error: { message: "No such checkout session" } },
        404
      );
    }
    if (isExpire && method === "POST") {
      if (nextExpireError) {
        const error = nextExpireError;
        nextExpireError = null;
        return stripeJson({ error: { message: error.message } }, error.status);
      }
      if (session.status === "open") {
        session.status = "expired";
      }
      return stripeJson(session);
    }
    if (method === "GET") {
      return stripeJson(session);
    }
  }

  if (method === "GET" && path.startsWith("/refunds?")) {
    const query = new URLSearchParams(path.slice("/refunds?".length));
    const paymentIntentId = query.get("payment_intent");
    return stripeJson({
      data: [...refundsById.values()].filter(
        (storedRefund) => storedRefund.payment_intent === paymentIntentId
      ),
    });
  }

  const refundMatch = /^\/refunds\/([^/?]+)$/.exec(path);
  if (method === "GET" && refundMatch) {
    const refundId = decodeURIComponent(refundMatch[1] ?? "");
    const storedRefund = refundsById.get(refundId);
    if (!storedRefund) {
      return stripeJson({ error: { message: "No such refund" } }, 404);
    }
    return stripeJson(storedRefund);
  }

  if (method === "POST" && path === "/refunds") {
    if (nextRefundError) {
      const error = nextRefundError;
      nextRefundError = null;
      return stripeJson(
        {
          error: {
            code: error.code,
            message: error.message,
            type: error.type,
          },
        },
        error.status
      );
    }
    const idempotencyKey = headers[STRIPE_HEADERS_KEY] ?? "";
    const existing = idempotentRefunds.get(idempotencyKey);
    if (existing) {
      return stripeJson(existing);
    }
    if (!body) {
      throw new Error("Missing refund body");
    }
    refundSequence += 1;
    const metadata: Record<string, string> = {};
    for (const [key, value] of body.entries()) {
      const match = /^metadata\[(.+)\]$/.exec(key);
      if (match?.[1]) {
        metadata[match[1]] = value;
      }
    }
    const refundObject = {
      amount: Number(body.get("amount")),
      charge: "ch_test_refund",
      id: `re_test_${refundSequence}`,
      metadata,
      object: "refund",
      payment_intent: body.get("payment_intent"),
      status: "succeeded",
    };
    idempotentRefunds.set(idempotencyKey, refundObject);
    refundsById.set(refundObject.id, refundObject);
    return stripeJson(refundObject);
  }

  throw new Error(`Unhandled Stripe request: ${method} ${path}`);
}

const fetchMock = vi.fn(stripeFetchMock);

function sessionContext(id: string, role = "user") {
  return {
    session: {
      staff:
        role === "admin"
          ? {
              id: "staff-row-staff",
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
        name: id === "staff" ? "QA Staff" : "QA Buyer",
        role,
      },
    },
  };
}

const adminContext = sessionContext("staff", "admin");

function run(sql: string, ...params: unknown[]) {
  const statement = database.$client as unknown as {
    prepare: (query: string) => {
      bind: (...values: unknown[]) => { run: () => Promise<unknown> };
      run: () => Promise<unknown>;
    };
  };
  return params.length > 0
    ? statement
        .prepare(sql)
        .bind(...params)
        .run()
    : statement.prepare(sql).run();
}

async function queryAll<T>(sql: string, ...params: unknown[]): Promise<T[]> {
  const statement = database.$client as unknown as {
    prepare: (query: string) => {
      all: () => Promise<{ results: T[] }>;
      bind: (...values: unknown[]) => {
        all: () => Promise<{ results: T[] }>;
      };
    };
  };
  const prepared = statement.prepare(sql);
  const bound = params.length > 0 ? prepared.bind(...params) : null;
  const result = bound ? await bound.all() : await prepared.all();
  return result.results;
}

async function seedUser(id = "buyer") {
  await run(
    "insert into user(id,name,email,stripe_customer_id) values(?,?,?,?)",
    id,
    "QA Buyer",
    `${id}@example.invalid`,
    `cus_${id}`
  );
}

async function seedProduct(input: {
  categoryId?: string;
  id: string;
  price: number;
  quantity: number;
  salePrice?: number | null;
  title: string;
}) {
  await run(
    "insert into categories(id,name,slug) values('cat-apparel','Apparel','apparel'),('cat-workshops','Workshops','workshops') on conflict do nothing"
  );
  await run(
    "insert into products(id,title,slug,price,sale_price,quantity,category_id,is_active,created_at,updated_at) values(?,?,?,?,?,?,?,1,1,1)",
    input.id,
    input.title,
    `product-${input.id}`,
    input.price,
    input.salePrice ?? null,
    input.quantity,
    input.categoryId ?? "cat-apparel"
  );
}

async function seedWorkshop(input: {
  capacity: number;
  id: string;
  price: number;
  title: string;
}) {
  const start = Date.parse("2100-01-01T18:00:00.000Z");
  await run(
    "insert into events(id,title,slug,start_date,end_date,price,capacity,is_active,created_at,updated_at,location,instructor) values(?,?,?,?,?,?,?,1,1,1,'ReLUXURY Studio','QA Instructor')",
    input.id,
    input.title,
    `workshop-${input.id}`,
    start,
    start + 3_600_000,
    input.price,
    input.capacity
  );
  await seedProduct({
    categoryId: "cat-workshops",
    id: input.id,
    price: input.price,
    quantity: input.capacity,
    title: input.title,
  });
}

async function seedConsignmentProduct(input: {
  id: string;
  price: number;
  title: string;
}) {
  await seedProduct({
    id: input.id,
    price: input.price,
    quantity: 1,
    title: input.title,
  });
  await run(
    "insert into consignment_items(id,title,seller_name,status,ownership_mode,product_id,created_at,updated_at) values(?,?,?,?,?,?,1,1)",
    `cons-${input.id}`,
    input.title,
    "QA Seller",
    "listed",
    "outright",
    input.id
  );
}

async function addCart(
  userId: string,
  productId: string,
  quantity: number,
  id: string = crypto.randomUUID(),
  size: string | null = null
) {
  await run(
    "insert into cart_items(id,user_id,product_id,quantity,size,created_at,updated_at) values(?,?,?,?,?,1,1)",
    id,
    userId,
    productId,
    quantity,
    size
  );
}

interface OrderResult {
  checkoutUrl?: string;
  orderId: string;
  orderNumber: string;
}

async function placeOrder(
  userId: string,
  checkoutKey: string = crypto.randomUUID(),
  email = "buyer@example.invalid",
  context: unknown = sessionContext(userId)
) {
  const result = await Reflect.apply(createOrder, null, [
    {
      context,
      data: {
        checkoutKey,
        deliveryMethod: "pickup",
        email,
        name: "QA Buyer",
      },
    },
  ]);
  return result as OrderResult;
}

async function getOrder(orderId: string) {
  return database.query.orders.findFirst({
    where: eq(schema.orders.id, orderId),
  });
}

async function getProduct(productId: string) {
  return database.query.products.findFirst({
    where: eq(schema.products.id, productId),
  });
}

async function outboxRows() {
  return queryAll<{
    dedupe_key: string;
    kind: string;
    recipient: string;
    status: string;
    subject: string;
  }>(
    "select dedupe_key, kind, recipient, status, subject from notification_outbox order by kind, dedupe_key"
  );
}

async function refundRows(orderId: string) {
  return queryAll<{
    amount_cents: number;
    id: string;
    refund_key: string;
    status: string;
    stripe_refund_id: string | null;
    stripe_status: string | null;
  }>(
    "select id, refund_key, amount_cents, status, stripe_refund_id, stripe_status from order_refunds where order_id=? order by refund_key",
    orderId
  );
}

async function webhookEvent() {
  return queryAll<{ id: string; type: string }>(
    "select id, type from payment_webhook_events order by id"
  );
}

function checkoutEvent(
  id: string,
  type: string,
  session: Partial<StripeSession> & { metadata?: Record<string, string> }
) {
  return {
    data: { object: { object: "checkout.session", ...session } },
    id,
    livemode: false,
    type,
  };
}

async function deliverWebhookRaw(event: unknown) {
  const payload = JSON.stringify(event);
  const signature = await signStripeWebhookPayload({
    payload,
    secret: WEBHOOK_SECRET,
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

async function refund(
  orderId: string,
  options: { amountCents?: number; refundKey?: string } = {}
) {
  return Reflect.apply(adminRefundOrder, null, [
    {
      context: adminContext,
      data: {
        amountCents: options.amountCents,
        orderId,
        refundKey: options.refundKey ?? crypto.randomUUID(),
      },
    },
  ]) as Promise<{
    orderId: string;
    paymentStatus: string;
    refundedAmount: number;
    reservationStatus: string;
  } | null>;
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
  resetStripeMockState();
  fetchMock.mockClear();
  vi.mocked(auditAction).mockClear();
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
    "product_images",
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

describe("Stripe-hosted Checkout payment lifecycle", () => {
  it("holds inventory and workshop seats until a signed webhook confirms payment", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 100,
      quantity: 5,
      title: "Wool Coat",
    });
    await seedWorkshop({
      capacity: 3,
      id: "ws-1",
      price: 45,
      title: "Sewing 101",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    await addCart("buyer", "ws-1", 1, "cart-ws");

    const checkoutKey = crypto.randomUUID();
    const placed = await placeOrder("buyer", checkoutKey);
    expect(placed.orderId).toBeTruthy();
    expect(placed.orderNumber).toMatch(/^RLX-/);
    expect(placed.checkoutUrl).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_1"
    );

    expect(stripeCalls).toHaveLength(1);
    const [sessionCall] = stripeCalls;
    expect(sessionCall?.path).toBe("/checkout/sessions");
    expect(sessionCall?.method).toBe("POST");
    expect(sessionCall?.headers.Authorization).toBe(`Bearer ${TEST_KEY}`);
    expect(sessionCall?.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded"
    );
    expect(sessionCall?.headers[STRIPE_HEADERS_KEY]).toMatch(
      new RegExp(`^checkout-session:${placed.orderId}:\\d+$`)
    );
    const body = sessionCall?.body;
    expect(body?.get("mode")).toBe("payment");
    expect(body?.get("customer")).toBe("cus_buyer");
    expect(body?.get("customer_email")).toBeNull();
    expect(body?.get("client_reference_id")).toBe(placed.orderId);
    expect(body?.get("metadata[orderId]")).toBe(placed.orderId);
    expect(body?.get("metadata[orderNumber]")).toBe(placed.orderNumber);
    expect(body?.get("success_url")).toBe(
      `https://pr-1.reluxury.shop/checkout?success=1&orderId=${placed.orderId}&session_id={CHECKOUT_SESSION_ID}`
    );
    expect(body?.get("cancel_url")).toBe(
      `https://pr-1.reluxury.shop/checkout?canceled=1&orderId=${placed.orderId}`
    );
    expect(parsedLineItems(body as URLSearchParams)).toEqual([
      { quantity: 2, title: "Wool Coat", unitAmountCents: 10_000 },
      { quantity: 1, title: "Sewing 101", unitAmountCents: 4500 },
    ]);

    const pendingOrder = await getOrder(placed.orderId);
    expect(pendingOrder).toMatchObject({
      paymentStatus: "unpaid",
      reservationStatus: "reserved",
      status: "pending",
      stripeCheckoutSessionId: "cs_test_1",
      stripeCheckoutUrl: "https://checkout.stripe.com/c/pay/cs_test_1",
      stripePaymentIntentId: null,
      total: 245,
    });
    expect(pendingOrder?.stripeCheckoutExpiresAt?.getTime()).toBe(
      Number(body?.get("expires_at")) * 1000
    );
    expect((await getProduct("coat"))?.quantity).toBe(3);
    // Registration trigger reduces workshop product quantity by reserved seats.
    expect((await getProduct("ws-1"))?.quantity).toBe(2);
    const registrations = await queryAll<{
      event_id: string;
      order_id: string;
      payment_status: string;
      seats: number;
      status: string;
      user_id: string;
    }>(
      "select event_id, order_id, payment_status, seats, status, user_id from event_registrations"
    );
    expect(registrations).toEqual([
      {
        event_id: "ws-1",
        order_id: placed.orderId,
        payment_status: "pending",
        seats: 1,
        status: "pending_payment",
        user_id: "buyer",
      },
    ]);
    // Cart lines stay in place while the reservation is pending so a reload
    // or abandoned Checkout page never leaves the customer with an empty cart.
    expect(
      await queryAll(
        "select product_id, quantity from cart_items where user_id='buyer' order by product_id"
      )
    ).toEqual([
      { product_id: "coat", quantity: 2 },
      { product_id: "ws-1", quantity: 1 },
    ]);
    expect(await outboxRows()).toEqual([]);

    // Double-submitting the same checkout key resumes the same session.
    const retried = await placeOrder("buyer", checkoutKey);
    expect(retried).toEqual(placed);
    expect(stripeCalls).toHaveLength(1);
    expect((await getProduct("coat"))?.quantity).toBe(3);
    expect((await getProduct("ws-1"))?.quantity).toBe(2);
    expect((await queryAll("select id from event_registrations")).length).toBe(
      1
    );
    expect(
      await queryAll(
        "select product_id, quantity from cart_items where user_id='buyer' order by product_id"
      )
    ).toEqual([
      { product_id: "coat", quantity: 2 },
      { product_id: "ws-1", quantity: 1 },
    ]);

    const paidEvent = checkoutEvent(
      "evt_paid_1",
      "checkout.session.completed",
      {
        amount_total: 24_500,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_test_1",
        payment_status: "paid",
        status: "complete",
      }
    );
    const response = await deliverWebhookRaw(paidEvent);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });

    const paidOrder = await getOrder(placed.orderId);
    expect(paidOrder).toMatchObject({
      paymentFailureReason: null,
      paymentStatus: "paid",
      reservationStatus: "committed",
      status: "confirmed",
      stripePaymentIntentId: "pi_test_1",
    });
    expect(paidOrder?.paidAt).toBeInstanceOf(Date);
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "paid", status: "registered" }]);
    expect((await getProduct("coat"))?.quantity).toBe(3);
    expect((await getProduct("ws-1"))?.quantity).toBe(2);
    expect(await queryAll("select * from cart_items")).toEqual([]);

    const outbox = await outboxRows();
    expect(outbox).toEqual([
      {
        dedupe_key: "admin_new_order",
        kind: "admin_new_order",
        recipient: "admin@example.invalid",
        status: "captured",
        subject: `[ReLUXURY Admin] New order ${placed.orderNumber} — $245.00`,
      },
      {
        dedupe_key: "admin_workshop_roster",
        kind: "admin_workshop_roster",
        recipient: "admin@example.invalid",
        status: "captured",
        subject: `[ReLUXURY Admin] Workshop roster updated — ${placed.orderNumber}`,
      },
      {
        dedupe_key: "order_confirmation",
        kind: "order_confirmation",
        recipient: "buyer@example.invalid",
        status: "captured",
        subject: `Order ${placed.orderNumber} confirmed — ReLUXURY`,
      },
      {
        dedupe_key: "workshop_confirmation:ws-1",
        kind: "workshop_confirmation",
        recipient: "buyer@example.invalid",
        status: "captured",
        subject: "You're registered — Sewing 101",
      },
    ]);
    expect(await webhookEvent()).toEqual([
      { id: "evt_paid_1", type: "checkout.session.completed" },
    ]);

    // Stripe redelivery is acknowledged without duplicating effects or outbox.
    const duplicate = await deliverWebhookRaw(paidEvent);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ duplicate: true, received: true });
    expect(await outboxRows()).toHaveLength(4);
    expect(await webhookEvent()).toHaveLength(1);

    // A racing checkout sync that also marks the order paid is deduped too.
    await markOrderPaid(database as unknown as AppDb, {
      amountTotalCents: 24_500,
      orderId: placed.orderId,
      paymentIntentId: "pi_test_1",
      sessionId: "cs_test_1",
    });
    expect(await outboxRows()).toHaveLength(4);

    const badSignature = await handleStripeWebhook(
      new Request("https://pr-1.reluxury.shop/api/webhooks/stripe", {
        body: JSON.stringify(paidEvent),
        headers: { "stripe-signature": "t=1,v1=deadbeef" },
        method: "POST",
      }),
      WEBHOOK_SECRET
    );
    expect(badSignature.status).toBe(400);

    const liveResponse = await deliverWebhookRaw({
      ...checkoutEvent("evt_live_1", "checkout.session.completed", {
        amount_total: 24_500,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_status: "paid",
      }),
      livemode: true,
    });
    expect(liveResponse.status).toBe(400);
    expect(await liveResponse.text()).toBe("Live mode events are not accepted");
    expect(await webhookEvent()).toHaveLength(1);

    const ignored = await deliverWebhookRaw({
      data: { object: { id: "cus_1" } },
      id: "evt_ignored_1",
      livemode: false,
      type: "customer.created",
    });
    expect(ignored.status).toBe(200);
    expect(await outboxRows()).toHaveLength(4);
    expect(await webhookEvent()).toHaveLength(2);
  });

  it("accepts live-mode webhooks only in live mode and records live_mode", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "live-coat",
      price: 30,
      quantity: 1,
      title: "Live Coat",
    });
    await addCart("buyer", "live-coat", 1, "cart-live");
    const placed = await placeOrder("buyer");

    const originalMode = hoisted.env.STRIPE_MODE;
    hoisted.env.STRIPE_MODE = "live";
    try {
      const testEvent = await deliverWebhookRaw({
        ...checkoutEvent("evt_live_reject_test", "checkout.session.completed", {
          amount_total: 3000,
          id: "cs_test_1",
          metadata: { orderId: placed.orderId },
          payment_status: "paid",
        }),
        livemode: false,
      });
      expect(testEvent.status).toBe(400);
      expect(await testEvent.text()).toBe(
        "Test mode events are not accepted in live mode"
      );

      const liveEvent = await deliverWebhookRaw({
        ...checkoutEvent("evt_live_paid", "checkout.session.completed", {
          amount_total: 3000,
          id: "cs_live_1",
          metadata: { orderId: placed.orderId },
          payment_intent: "pi_live_1",
          payment_status: "paid",
          status: "complete",
        }),
        livemode: true,
      });
      expect(liveEvent.status).toBe(200);
      expect(await liveEvent.json()).toEqual({ received: true });
      expect(
        await queryAll<{ id: string; live_mode: number }>(
          "select id, live_mode from payment_webhook_events order by id"
        )
      ).toEqual([{ id: "evt_live_paid", live_mode: 1 }]);
      expect(await getOrder(placed.orderId)).toMatchObject({
        paymentStatus: "paid",
        stripePaymentIntentId: "pi_live_1",
      });
    } finally {
      if (originalMode === undefined) {
        Reflect.deleteProperty(hoisted.env, "STRIPE_MODE");
      } else {
        hoisted.env.STRIPE_MODE = originalMode;
      }
    }
  });

  it("rolls back the webhook claim on processing failure so Stripe can retry the same event", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 30,
      quantity: 2,
      title: "Retry Coat",
    });
    await addCart("buyer", "coat", 1, "cart-retry");
    const placed = await placeOrder("buyer");

    const failing = await deliverWebhookRaw(
      checkoutEvent("evt_retry_1", "checkout.session.completed", {
        amount_total: 99_999,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_retry_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    expect(failing.status).toBe(500);
    expect(await failing.text()).toBe("Webhook processing failed");
    expect(await webhookEvent()).toEqual([]);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "unpaid",
      reservationStatus: "reserved",
      status: "pending",
    });
    expect((await getProduct("coat"))?.quantity).toBe(1);
    expect(await outboxRows()).toEqual([]);

    const retried = await deliverWebhookRaw(
      checkoutEvent("evt_retry_1", "checkout.session.completed", {
        amount_total: 3000,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_retry_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    expect(retried.status).toBe(200);
    expect(await webhookEvent()).toEqual([
      { id: "evt_retry_1", type: "checkout.session.completed" },
    ]);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "paid",
      reservationStatus: "committed",
      status: "confirmed",
    });
    expect((await getProduct("coat"))?.quantity).toBe(1);
    expect((await outboxRows()).map((row) => row.kind)).toEqual([
      "admin_new_order",
      "order_confirmation",
    ]);
  });

  it("releases holds and restores the cart once on cancel, failure, expiry, and permits a fresh checkout", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Trench Coat",
    });
    await seedWorkshop({
      capacity: 3,
      id: "ws-1",
      price: 60,
      title: "Denim Repair",
    });
    await seedConsignmentProduct({
      id: "bag",
      price: 80,
      title: "Designer Bag",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    await addCart("buyer", "ws-1", 2, "cart-ws");
    await addCart("buyer", "bag", 1, "cart-bag");

    const first = await placeOrder("buyer");
    expect(first.checkoutUrl).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_1"
    );
    expect((await getOrder(first.orderId))?.total).toBe(300);
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect((await getProduct("ws-1"))?.quantity).toBe(1);
    expect((await getProduct("bag"))?.quantity).toBe(0);
    expect(
      await queryAll(
        "select status, sold_order_id from consignment_items where id='cons-bag'"
      )
    ).toEqual([{ sold_order_id: first.orderId, status: "sold_online" }]);

    const orderItemIds = (
      await queryAll<{ id: string }>(
        "select id from order_items where order_id=?",
        first.orderId
      )
    ).map((row) => row.id);
    expect(orderItemIds).toHaveLength(3);

    const cancelled = await Reflect.apply(cancelCheckout, null, [
      { context: sessionContext("buyer"), data: { orderId: first.orderId } },
    ]);
    expect(cancelled).toMatchObject({
      orderId: first.orderId,
      orderStatus: "cancelled",
      paymentFailureReason: "Customer canceled checkout",
      paymentStatus: "cancelled",
      reservationStatus: "released",
    });
    expect(
      stripeCalls.filter(
        (call) => call.path === "/checkout/sessions/cs_test_1/expire"
      )
    ).toHaveLength(1);
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(3);
    expect((await getProduct("bag"))?.quantity).toBe(1);
    expect(
      await queryAll(
        "select status, sold_order_id from consignment_items where id='cons-bag'"
      )
    ).toEqual([{ sold_order_id: null, status: "listed" }]);
    expect(
      await queryAll(
        "select status, payment_status, seats from event_registrations where order_id=?",
        first.orderId
      )
    ).toEqual([{ payment_status: "pending", seats: 2, status: "cancelled" }]);
    const restoredCart = await queryAll<{
      id: string;
      product_id: string;
      quantity: number;
      user_id: string;
    }>(
      "select id, product_id, quantity, user_id from cart_items where user_id='buyer' order by product_id"
    );
    expect(
      restoredCart.map((row) => ({
        product_id: row.product_id,
        quantity: row.quantity,
        user_id: row.user_id,
      }))
    ).toEqual([
      { product_id: "bag", quantity: 1, user_id: "buyer" },
      { product_id: "coat", quantity: 2, user_id: "buyer" },
      { product_id: "ws-1", quantity: 2, user_id: "buyer" },
    ]);
    expect(restoredCart.filter((row) => orderItemIds.includes(row.id))).toEqual(
      []
    );
    expect(await outboxRows()).toEqual([]);

    // Repeated cancel/release calls are no-ops (no extra Stripe call, cart dupes).
    const callsBeforeRepeat = stripeCalls.length;
    const cancelledAgain = await Reflect.apply(cancelCheckout, null, [
      { context: sessionContext("buyer"), data: { orderId: first.orderId } },
    ]);
    expect(cancelledAgain).toMatchObject({
      paymentStatus: "cancelled",
      reservationStatus: "released",
    });
    expect(stripeCalls).toHaveLength(callsBeforeRepeat);
    expect(
      await releaseOrderReservation(
        database as unknown as AppDb,
        first.orderId,
        {
          paymentStatus: "cancelled",
        }
      )
    ).toBe(false);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(3);
    expect((await getProduct("coat"))?.quantity).toBe(4);

    // The restored cart supports a fresh checkout key and a new order.
    const second = await placeOrder("buyer");
    expect(second.orderId).not.toBe(first.orderId);
    expect(second.checkoutUrl).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_2"
    );
    expect((await getProduct("bag"))?.quantity).toBe(0);
    expect(
      await queryAll(
        "select status, sold_order_id from consignment_items where id='cons-bag'"
      )
    ).toEqual([{ sold_order_id: second.orderId, status: "sold_online" }]);

    const failedResponse = await deliverWebhookRaw(
      checkoutEvent(
        "evt_async_failed",
        "checkout.session.async_payment_failed",
        {
          amount_total: 30_000,
          id: "cs_test_2",
          metadata: { orderId: second.orderId },
          payment_status: "unpaid",
          status: "complete",
        }
      )
    );
    expect(failedResponse.status).toBe(200);
    expect(await getOrder(second.orderId)).toMatchObject({
      paymentFailureReason: "Payment failed",
      paymentStatus: "failed",
      reservationStatus: "released",
      status: "cancelled",
    });
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        second.orderId
      )
    ).toEqual([{ payment_status: "failed", status: "cancelled" }]);
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(3);
    expect((await getProduct("bag"))?.quantity).toBe(1);
    expect(
      await queryAll(
        "select id from cart_items where user_id='buyer' order by product_id"
      )
    ).toHaveLength(3);
    expect(await outboxRows()).toEqual([]);

    const third = await placeOrder("buyer");
    const expiredResponse = await deliverWebhookRaw(
      checkoutEvent("evt_expired", "checkout.session.expired", {
        amount_total: 30_000,
        id: "cs_test_3",
        metadata: { orderId: third.orderId },
        payment_status: "unpaid",
        status: "expired",
      })
    );
    expect(expiredResponse.status).toBe(200);
    expect(await getOrder(third.orderId)).toMatchObject({
      paymentFailureReason: "Checkout session expired",
      paymentStatus: "cancelled",
      reservationStatus: "released",
    });
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(3);

    const fourth = await placeOrder("buyer");
    const intentFailed = await deliverWebhookRaw({
      data: {
        object: {
          id: "pi_attempt_failed",
          metadata: { orderId: fourth.orderId },
          object: "payment_intent",
        },
      },
      id: "evt_intent_failed",
      livemode: false,
      type: "payment_intent.payment_failed",
    });
    expect(intentFailed.status).toBe(200);
    // A failed card attempt keeps the reservation alive so the buyer can retry.
    expect(await getOrder(fourth.orderId)).toMatchObject({
      paymentFailureReason: "Payment attempt failed",
      paymentStatus: "unpaid",
      reservationStatus: "reserved",
      status: "pending",
    });
    expect((await getProduct("coat"))?.quantity).toBe(2);

    const recovered = await deliverWebhookRaw(
      checkoutEvent("evt_paid_4", "checkout.session.completed", {
        amount_total: 30_000,
        id: "cs_test_4",
        metadata: { orderId: fourth.orderId },
        payment_intent: "pi_attempt_failed",
        payment_status: "paid",
        status: "complete",
      })
    );
    expect(recovered.status).toBe(200);
    expect(await getOrder(fourth.orderId)).toMatchObject({
      paymentFailureReason: null,
      paymentStatus: "paid",
      reservationStatus: "committed",
      status: "confirmed",
      stripePaymentIntentId: "pi_attempt_failed",
    });
    expect((await outboxRows()).length).toBeGreaterThan(0);
  });

  it("releases the reservation when session creation fails and lazily expires stale holds", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 20,
      quantity: 5,
      title: "Silk Scarf",
    });
    await addCart("buyer", "coat", 2);

    nextSessionError = { message: "Stripe is down", status: 500 };
    const key = crypto.randomUUID();
    await expect(placeOrder("buyer", key)).rejects.toThrow(
      "Stripe request failed (500): Stripe is down"
    );
    const failedOrder = await database.query.orders.findFirst();
    expect(failedOrder).toMatchObject({
      paymentFailureReason: "Could not start Stripe Checkout",
      paymentStatus: "cancelled",
      reservationStatus: "released",
      status: "cancelled",
    });
    expect(failedOrder?.stripeCheckoutUrl).toBeNull();
    expect((await getProduct("coat"))?.quantity).toBe(5);
    expect(
      await queryAll("select quantity from cart_items where user_id='buyer'")
    ).toEqual([{ quantity: 2 }]);
    expect(await outboxRows()).toEqual([]);

    // Reusing a released checkout key is rejected rather than reviving the order.
    await expect(placeOrder("buyer", key)).rejects.toThrow(
      "Checkout session expired. Refresh checkout to start a new order."
    );

    const fresh = await placeOrder("buyer");
    const reservedOrder = await getOrder(fresh.orderId);
    expect(reservedOrder).toMatchObject({
      paymentStatus: "unpaid",
      reservationStatus: "reserved",
    });
    expect((await getProduct("coat"))?.quantity).toBe(3);

    // Lazy expiry releases reservations whose Checkout session TTL has passed.
    await run(
      "update orders set stripe_checkout_expires_at=? where id=?",
      Date.now() - 1000,
      fresh.orderId
    );
    const firstPass = await releaseExpiredOrderReservations(
      database as unknown as AppDb,
      Date.now()
    );
    expect(firstPass).toEqual([fresh.orderId]);
    expect(await getOrder(fresh.orderId)).toMatchObject({
      paymentFailureReason: "Checkout session expired",
      paymentStatus: "cancelled",
      reservationStatus: "released",
    });
    expect((await getProduct("coat"))?.quantity).toBe(5);
    expect(
      await queryAll("select quantity from cart_items where user_id='buyer'")
    ).toEqual([{ quantity: 2 }]);
    expect(
      await releaseExpiredOrderReservations(
        database as unknown as AppDb,
        Date.now()
      )
    ).toEqual([]);

    // A late payment after release is flagged for manual review, not re-held.
    const late = await deliverWebhookRaw(
      checkoutEvent("evt_late_paid", "checkout.session.completed", {
        amount_total: 4000,
        id: "cs_test_1",
        metadata: { orderId: fresh.orderId },
        payment_intent: "pi_late_paid",
        payment_status: "paid",
        status: "complete",
      })
    );
    expect(late.status).toBe(200);
    expect(await getOrder(fresh.orderId)).toMatchObject({
      paymentFailureReason:
        "Payment received after reservation release — manual review required",
      paymentStatus: "paid",
      reservationStatus: "released",
      status: "cancelled",
      stripePaymentIntentId: "pi_late_paid",
    });
    expect((await getProduct("coat"))?.quantity).toBe(5);
    const outbox = await outboxRows();
    expect(outbox.map((row) => row.kind)).toEqual([
      "admin_payment_needs_review",
    ]);
    expect(outbox[0]?.recipient).toBe("admin@example.invalid");
  });

  it("commits zero-total orders immediately without calling Stripe", async () => {
    await seedUser("buyer");
    await seedWorkshop({
      capacity: 4,
      id: "ws-free",
      price: 0,
      title: "Free Mending Clinic",
    });
    await addCart("buyer", "ws-free", 2, "cart-free");

    const placed = await placeOrder("buyer");
    expect(placed.checkoutUrl).toBeUndefined();
    expect(stripeCalls).toHaveLength(0);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "paid",
      reservationStatus: "committed",
      status: "confirmed",
      stripeCheckoutSessionId: null,
      stripePaymentIntentId: null,
      total: 0,
    });
    expect(
      await queryAll(
        "select status, payment_status, seats from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "paid", seats: 2, status: "registered" }]);
    expect((await getProduct("ws-free"))?.quantity).toBe(2);
    expect(await queryAll("select * from cart_items")).toEqual([]);
    expect((await outboxRows()).map((row) => row.kind)).toEqual([
      "admin_new_order",
      "admin_workshop_roster",
      "order_confirmation",
      "workshop_confirmation",
    ]);

    await expect(refund(placed.orderId)).rejects.toThrow(
      "Order has no Stripe payment to refund"
    );
    expect(stripeCalls).toHaveLength(0);
  });

  it("keeps refunds cumulative, idempotent, capped at total, and releases stock once on full refund", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await seedWorkshop({
      capacity: 4,
      id: "ws-1",
      price: 25,
      title: "Mending Lab",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    await addCart("buyer", "ws-1", 1, "cart-ws");

    const placed = await placeOrder("buyer");
    expect((await getOrder(placed.orderId))?.total).toBe(125);
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect((await getProduct("ws-1"))?.quantity).toBe(3);

    // Unpaid orders and non-staff callers cannot refund.
    await expect(refund(placed.orderId)).rejects.toThrow(
      "Only paid orders can be refunded"
    );
    await expect(
      Reflect.apply(adminRefundOrder, null, [
        {
          context: sessionContext("buyer"),
          data: {
            orderId: placed.orderId,
            refundKey: crypto.randomUUID(),
          },
        },
      ])
    ).rejects.toThrow("Forbidden");

    const paid = await deliverWebhookRaw(
      checkoutEvent("evt_paid_refund", "checkout.session.completed", {
        amount_total: 12_500,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_ref_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    expect(paid.status).toBe(200);
    expect((await outboxRows()).length).toBeGreaterThanOrEqual(4);
    const paidOutboxCount = (await outboxRows()).length;

    const firstKey = crypto.randomUUID();
    const firstRefund = await refund(placed.orderId, {
      amountCents: 2500,
      refundKey: firstKey,
    });
    expect(firstRefund).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
      reservationStatus: "committed",
    });
    const refundCalls = () =>
      stripeCalls.filter((call) => call.path === "/refunds");
    expect(refundCalls()).toHaveLength(1);
    expect(refundCalls()[0]?.headers[STRIPE_HEADERS_KEY]).toBe(
      `admin-refund:${placed.orderId}:${firstKey}`
    );
    expect(refundCalls()[0]?.body?.get("amount")).toBe("2500");
    expect(refundCalls()[0]?.body?.get("payment_intent")).toBe("pi_ref_1");
    expect(refundCalls()[0]?.body?.get("metadata[orderId]")).toBe(
      placed.orderId
    );
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect((await getProduct("ws-1"))?.quantity).toBe(3);
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "paid", status: "registered" }]);

    let outbox = await outboxRows();
    expect(outbox).toHaveLength(paidOutboxCount + 2);
    expect(
      outbox.filter(
        (row) => row.kind.startsWith("refund") || row.kind === "admin_refund"
      )
    ).toEqual([
      {
        dedupe_key: "refund:re_test_1:admin",
        kind: "admin_refund",
        recipient: "admin@example.invalid",
        status: "captured",
        subject: `[ReLUXURY Admin] Refund partially_refunded — ${placed.orderNumber}`,
      },
      {
        dedupe_key: "refund:re_test_1:customer",
        kind: "refund_confirmation",
        recipient: "buyer@example.invalid",
        status: "captured",
        subject: `Refund processed for order ${placed.orderNumber} — ReLUXURY`,
      },
    ]);

    // Retrying the same refund key returns the recorded summary without
    // creating another Stripe refund or notification.
    const retriedRefund = await refund(placed.orderId, {
      amountCents: 2500,
      refundKey: firstKey,
    });
    expect(retriedRefund).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
    });
    expect(refundCalls()).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(outbox.length);
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 2500,
        refund_key: firstKey,
        status: "succeeded",
        stripe_refund_id: "re_test_1",
      }),
    ]);

    // Over-refund is rejected before any Stripe request.
    const callsBeforeOver = stripeCalls.length;
    await expect(
      refund(placed.orderId, { amountCents: 10_001 })
    ).rejects.toThrow("Refund exceeds the remaining paid amount");
    expect(stripeCalls).toHaveLength(callsBeforeOver);

    // The matching charge.refunded webhook is deduped against the admin refund.
    const firstChargeRefund = await deliverWebhookRaw({
      data: {
        object: {
          amount_refunded: 2500,
          id: "ch_test_refund",
          metadata: { orderId: placed.orderId },
          object: "charge",
          payment_intent: "pi_ref_1",
          refunds: { data: [{ id: "re_test_1" }] },
        },
      },
      id: "evt_charge_refunded_1",
      livemode: false,
      type: "charge.refunded",
    });
    expect(firstChargeRefund.status).toBe(200);
    expect((await getOrder(placed.orderId))?.refundedAmount).toBe(25);
    expect(await outboxRows()).toHaveLength(outbox.length);

    // Second partial refund adds to the cumulative total with new notifications.
    const secondRefund = await refund(placed.orderId, { amountCents: 2500 });
    expect(secondRefund).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 50,
    });
    expect(refundCalls()[1]?.body?.get("amount")).toBe("2500");
    outbox = await outboxRows();
    expect(
      outbox.filter((row) => row.dedupe_key.startsWith("refund:re_test_2"))
    ).toHaveLength(2);
    expect(await outboxRows()).toHaveLength(paidOutboxCount + 4);

    const secondChargeRefund = await deliverWebhookRaw({
      data: {
        object: {
          amount_refunded: 5000,
          id: "ch_test_refund",
          object: "charge",
          payment_intent: "pi_ref_1",
          refunds: { data: [{ id: "re_test_2" }] },
        },
      },
      id: "evt_charge_refunded_2",
      livemode: false,
      type: "charge.refunded",
    });
    expect(secondChargeRefund.status).toBe(200);
    expect((await getOrder(placed.orderId))?.refundedAmount).toBe(50);
    expect(await outboxRows()).toHaveLength(paidOutboxCount + 4);

    // Final refund defaults to the remaining balance and releases the hold once.
    const finalRefund = await refund(placed.orderId);
    expect(finalRefund).toMatchObject({
      orderStatus: "cancelled",
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
    });
    expect(refundCalls()[2]?.body?.get("amount")).toBe("7500");
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "refunded", status: "cancelled" }]);
    const cart = await queryAll<{ product_id: string; quantity: number }>(
      "select product_id, quantity from cart_items where user_id='buyer' order by product_id"
    );
    expect(cart).toEqual([
      { product_id: "coat", quantity: 2 },
      { product_id: "ws-1", quantity: 1 },
    ]);
    outbox = await outboxRows();
    expect(await outboxRows()).toHaveLength(paidOutboxCount + 6);
    const fullRefundRows = outbox.filter((row) =>
      row.dedupe_key.startsWith("refund:re_test_3")
    );
    expect(
      fullRefundRows.map((row) => ({
        kind: row.kind,
        subject: row.subject,
      }))
    ).toEqual([
      {
        kind: "admin_refund",
        subject: `[ReLUXURY Admin] Refund refunded — ${placed.orderNumber}`,
      },
      {
        kind: "refund_confirmation",
        subject: `Refund processed for order ${placed.orderNumber} — ReLUXURY`,
      },
    ]);

    // The full-refund webhook and repeated release are idempotent.
    const fullChargeRefund = await deliverWebhookRaw({
      data: {
        object: {
          amount_refunded: 12_500,
          id: "ch_test_refund",
          metadata: { orderId: placed.orderId },
          object: "charge",
          payment_intent: "pi_ref_1",
          refunds: { data: [{ id: "re_test_3" }] },
        },
      },
      id: "evt_charge_refunded_3",
      livemode: false,
      type: "charge.refunded",
    });
    expect(fullChargeRefund.status).toBe(200);
    expect(await outboxRows()).toHaveLength(outbox.length);
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(2);
    await expect(refund(placed.orderId)).resolves.toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
    });
    expect(refundCalls()).toHaveLength(3);
  });

  it("records simultaneous distinct refunds that fit and restores stock and seats exactly once", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await seedWorkshop({
      capacity: 4,
      id: "ws-1",
      price: 25,
      title: "Mending Lab",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    await addCart("buyer", "ws-1", 1, "cart-ws");
    const placed = await placeOrder("buyer");
    const paid = await deliverWebhookRaw(
      checkoutEvent("evt_paid_parallel", "checkout.session.completed", {
        amount_total: 12_500,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_parallel_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    expect(paid.status).toBe(200);
    const paidOutboxCount = (await outboxRows()).length;

    const firstKey = crypto.randomUUID();
    const secondKey = crypto.randomUUID();
    const results = await Promise.all([
      refund(placed.orderId, { amountCents: 5000, refundKey: firstKey }),
      refund(placed.orderId, { amountCents: 7500, refundKey: secondKey }),
    ]);
    expect(results.every(Boolean)).toBe(true);

    const refundCalls = () =>
      stripeCalls.filter((call) => call.path === "/refunds");
    expect(refundCalls()).toHaveLength(2);
    expect(
      new Set(refundCalls().map((call) => call.headers[STRIPE_HEADERS_KEY]))
    ).toEqual(
      new Set([
        `admin-refund:${placed.orderId}:${firstKey}`,
        `admin-refund:${placed.orderId}:${secondKey}`,
      ])
    );
    const refundAmounts = refundCalls().map((call) => call.body?.get("amount"));
    expect(refundAmounts).toHaveLength(2);
    expect(new Set(refundAmounts)).toEqual(new Set(["5000", "7500"]));

    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
      status: "cancelled",
    });
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "refunded", status: "cancelled" }]);
    expect(
      await queryAll<{ product_id: string; quantity: number }>(
        "select product_id, quantity from cart_items where user_id='buyer' order by product_id"
      )
    ).toEqual([
      { product_id: "coat", quantity: 2 },
      { product_id: "ws-1", quantity: 1 },
    ]);
    const parallelRefundRows = (await refundRows(placed.orderId)).map(
      (row) => ({
        amount_cents: row.amount_cents,
        refund_key: row.refund_key,
        status: row.status,
      })
    );
    expect(parallelRefundRows).toHaveLength(2);
    expect(parallelRefundRows).toEqual(
      expect.arrayContaining([
        { amount_cents: 5000, refund_key: firstKey, status: "succeeded" },
        { amount_cents: 7500, refund_key: secondKey, status: "succeeded" },
      ])
    );

    const refundOutbox = (await outboxRows()).filter(
      (row) => row.kind === "admin_refund" || row.kind === "refund_confirmation"
    );
    expect(refundOutbox).toHaveLength(4);
    expect(
      refundOutbox.every(
        (row) =>
          row.dedupe_key.startsWith("refund:re_test_1") ||
          row.dedupe_key.startsWith("refund:re_test_2")
      )
    ).toBe(true);
    expect(
      new Set(refundOutbox.map((row) => row.dedupe_key.split(":")[1]))
    ).toEqual(new Set(["re_test_1", "re_test_2"]));
    expect(await outboxRows()).toHaveLength(paidOutboxCount + 4);
  });

  it("rejects a concurrent distinct refund key that would exceed the remaining balance", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await seedWorkshop({
      capacity: 4,
      id: "ws-1",
      price: 25,
      title: "Mending Lab",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    await addCart("buyer", "ws-1", 1, "cart-ws");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_conflict", "checkout.session.completed", {
        amount_total: 12_500,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_conflict_1",
        payment_status: "paid",
        status: "complete",
      })
    );

    const firstKey = crypto.randomUUID();
    const secondKey = crypto.randomUUID();
    const results = await Promise.allSettled([
      refund(placed.orderId, { amountCents: 7500, refundKey: firstKey }),
      refund(placed.orderId, { amountCents: 7500, refundKey: secondKey }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]?.reason)).toContain(
      "Refund exceeds the remaining paid amount"
    );

    const refundCalls = () =>
      stripeCalls.filter((call) => call.path === "/refunds");
    expect(refundCalls()).toHaveLength(1);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 75,
      reservationStatus: "committed",
    });
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect((await getProduct("ws-1"))?.quantity).toBe(3);
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 7500,
        status: "succeeded",
      }),
    ]);

    // The losing key was never claimed, so retrying it still cannot over-refund.
    const losingKey = results[0]?.status === "rejected" ? firstKey : secondKey;
    await expect(
      refund(placed.orderId, { amountCents: 7500, refundKey: losingKey })
    ).rejects.toThrow("Refund exceeds the remaining paid amount");
    expect(refundCalls()).toHaveLength(1);

    const finalRefund = await refund(placed.orderId);
    expect(finalRefund).toMatchObject({
      orderStatus: "cancelled",
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
    });
    expect(refundCalls()).toHaveLength(2);
    expect(refundCalls()[1]?.body?.get("amount")).toBe("5000");
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "refunded", status: "cancelled" }]);
    expect((await refundRows(placed.orderId)).map((row) => row.status)).toEqual(
      ["succeeded", "succeeded"]
    );

    // A late older partial-refund webhook cannot downgrade the full refund or
    // restore inventory a second time.
    const outboxBefore = await outboxRows();
    const lateWebhook = await deliverWebhookRaw({
      data: {
        object: {
          amount_refunded: 7500,
          id: "ch_test_conflict",
          metadata: { orderId: placed.orderId },
          object: "charge",
          payment_intent: "pi_conflict_1",
          refunds: {
            data: [
              {
                amount: 7500,
                id: "re_test_1",
                metadata: {
                  claimId: "",
                  orderId: placed.orderId,
                  refundKey: losingKey,
                },
              },
            ],
          },
        },
      },
      id: "evt_charge_conflict_older",
      livemode: false,
      type: "charge.refunded",
    });
    expect(lateWebhook.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
    });
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      (
        await queryAll(
          "select id from cart_items where user_id='buyer' and product_id='coat'"
        )
      ).length
    ).toBe(1);
    expect(await outboxRows()).toHaveLength(outboxBefore.length);
  });

  it("recovers pending refund claims after Stripe failures and crashes before or after Stripe", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await seedWorkshop({
      capacity: 4,
      id: "ws-1",
      price: 25,
      title: "Mending Lab",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    await addCart("buyer", "ws-1", 1, "cart-ws");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_recovery", "checkout.session.completed", {
        amount_total: 12_500,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_recovery_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    const paidOutboxCount = (await outboxRows()).length;

    const firstKey = crypto.randomUUID();
    nextRefundError = { message: "simulated outage", status: 500 };
    await expect(
      refund(placed.orderId, { amountCents: 2500, refundKey: firstKey })
    ).rejects.toThrow("Stripe request failed (500): simulated outage");
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "paid",
      refundedAmount: 0,
    });
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 2500,
        refund_key: firstKey,
        status: "pending",
        stripe_refund_id: null,
      }),
    ]);
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect((await getProduct("ws-1"))?.quantity).toBe(3);

    const recovered = await refund(placed.orderId, {
      amountCents: 2500,
      refundKey: firstKey,
    });
    expect(recovered).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
    });
    const refundCalls = () =>
      stripeCalls.filter((call) => call.path === "/refunds");
    expect(refundCalls()).toHaveLength(2);
    expect(
      refundCalls().map((call) => call.headers[STRIPE_HEADERS_KEY])
    ).toEqual([
      `admin-refund:${placed.orderId}:${firstKey}`,
      `admin-refund:${placed.orderId}:${firstKey}`,
    ]);
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 2500,
        refund_key: firstKey,
        status: "succeeded",
        stripe_refund_id: "re_test_1",
      }),
    ]);

    const callsBeforeMismatch = stripeCalls.length;
    await expect(
      refund(placed.orderId, { amountCents: 2600, refundKey: firstKey })
    ).rejects.toThrow("already used for a different amount");
    expect(stripeCalls).toHaveLength(callsBeforeMismatch);

    // Simulate one crash before Stripe was called and one after Stripe created
    // the refund but before its response reached the database.
    const beforeKey = crypto.randomUUID();
    const afterKey = crypto.randomUUID();
    const staleAt = Date.now() - 120_000;
    await run(
      "insert into order_refunds(id,order_id,refund_key,amount_cents,status,stripe_refund_id,stripe_status,created_at,updated_at) values(?,?,?,?,?,?,?,?,?)",
      "claim-before",
      placed.orderId,
      beforeKey,
      1000,
      "pending",
      null,
      null,
      staleAt,
      staleAt
    );
    await run(
      "insert into order_refunds(id,order_id,refund_key,amount_cents,status,stripe_refund_id,stripe_status,created_at,updated_at) values(?,?,?,?,?,?,?,?,?)",
      "claim-after",
      placed.orderId,
      afterKey,
      2000,
      "pending",
      null,
      null,
      staleAt,
      staleAt
    );
    const alreadyCreatedRefund = {
      amount: 2000,
      charge: "ch_test_refund",
      id: "re_recovered_after",
      metadata: {
        claimId: "claim-after",
        orderId: placed.orderId,
        refundKey: afterKey,
      },
      object: "refund",
      payment_intent: "pi_recovery_1",
      status: "succeeded",
    };
    refundsById.set("re_recovered_after", alreadyCreatedRefund);
    idempotentRefunds.set(
      `admin-refund:${placed.orderId}:${afterKey}`,
      alreadyCreatedRefund
    );

    const newKey = crypto.randomUUID();
    const finalRefund = await refund(placed.orderId, { refundKey: newKey });
    expect(finalRefund).toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
    });
    expect(refundCalls()).toHaveLength(4);
    expect(
      refundCalls().map((call) => call.headers[STRIPE_HEADERS_KEY])
    ).toEqual([
      `admin-refund:${placed.orderId}:${firstKey}`,
      `admin-refund:${placed.orderId}:${firstKey}`,
      `admin-refund:${placed.orderId}:${beforeKey}`,
      `admin-refund:${placed.orderId}:${newKey}`,
    ]);
    expect(
      refundCalls().some(
        (call) =>
          call.headers[STRIPE_HEADERS_KEY] ===
          `admin-refund:${placed.orderId}:${afterKey}`
      )
    ).toBe(false);
    expect(
      stripeCalls.some(
        (call) =>
          call.method === "GET" &&
          call.path.startsWith("/refunds?payment_intent=")
      )
    ).toBe(true);

    const ledger = await refundRows(placed.orderId);
    expect(ledger).toHaveLength(4);
    expect(
      ledger.map((row) => ({
        amount_cents: row.amount_cents,
        refund_key: row.refund_key,
        status: row.status,
        stripe_refund_id: row.stripe_refund_id,
      }))
    ).toEqual(
      expect.arrayContaining([
        {
          amount_cents: 2500,
          refund_key: firstKey,
          status: "succeeded",
          stripe_refund_id: "re_test_1",
        },
        {
          amount_cents: 1000,
          refund_key: beforeKey,
          status: "succeeded",
          stripe_refund_id: "re_test_2",
        },
        {
          amount_cents: 2000,
          refund_key: afterKey,
          status: "succeeded",
          stripe_refund_id: "re_recovered_after",
        },
        {
          amount_cents: 7000,
          refund_key: newKey,
          status: "succeeded",
          stripe_refund_id: "re_test_3",
        },
      ])
    );
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "refunded", status: "cancelled" }]);
    expect(
      (
        await queryAll(
          "select id from cart_items where user_id='buyer' order by product_id"
        )
      ).length
    ).toBe(2);
    expect(
      (await outboxRows()).filter(
        (row) =>
          row.kind === "admin_refund" || row.kind === "refund_confirmation"
      )
    ).toHaveLength(8);
    expect(await outboxRows()).toHaveLength(paidOutboxCount + 8);
  });

  it("releases a claim on a definitive Stripe rejection and allows a fresh key", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_rejection", "checkout.session.completed", {
        amount_total: 10_000,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_rejection_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    const paidOutboxCount = (await outboxRows()).length;
    const rejectKey = crypto.randomUUID();
    nextRefundError = {
      message: "This PaymentIntent has already been refunded.",
      status: 400,
    };
    await expect(
      refund(placed.orderId, { amountCents: 2500, refundKey: rejectKey })
    ).rejects.toThrow("Stripe rejected this refund attempt");
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 2500,
        refund_key: rejectKey,
        status: "failed",
        stripe_status: "failed",
      }),
    ]);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "paid",
      refundedAmount: 0,
    });

    const refundCalls = () =>
      stripeCalls.filter((call) => call.path === "/refunds");
    expect(refundCalls()).toHaveLength(1);
    const terminalRetry = await refund(placed.orderId, {
      amountCents: 2500,
      refundKey: rejectKey,
    }).catch((error: unknown) => error);
    expect(isTerminalRefundError(terminalRetry)).toBe(true);
    expect(refundErrorDisplayMessage(terminalRetry)).toBe(
      "This refund attempt failed at Stripe. Start a new refund."
    );
    expect(refundCalls()).toHaveLength(1);

    const freshKey = crypto.randomUUID();
    await expect(
      refund(placed.orderId, { amountCents: 2500, refundKey: freshKey })
    ).resolves.toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
    });
    expect(refundCalls()).toHaveLength(2);
    const rejectionLedger = await refundRows(placed.orderId);
    expect(rejectionLedger).toHaveLength(2);
    expect(
      rejectionLedger.map((row) => ({
        amount_cents: row.amount_cents,
        refund_key: row.refund_key,
        status: row.status,
      }))
    ).toEqual(
      expect.arrayContaining([
        { amount_cents: 2500, refund_key: freshKey, status: "succeeded" },
        { amount_cents: 2500, refund_key: rejectKey, status: "failed" },
      ])
    );
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect(
      (await outboxRows()).filter((row) => row.dedupe_key.startsWith("refund:"))
    ).toHaveLength(2);
    expect(await outboxRows()).toHaveLength(paidOutboxCount + 2);
  });

  it("deduplicates concurrent calls that reuse the same refund key", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_same_key", "checkout.session.completed", {
        amount_total: 10_000,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_same_key_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    const paidOutboxCount = (await outboxRows()).length;
    const key = crypto.randomUUID();
    const results = await Promise.all([
      refund(placed.orderId, { amountCents: 2500, refundKey: key }),
      refund(placed.orderId, { amountCents: 2500, refundKey: key }),
    ]);
    expect(results.every(Boolean)).toBe(true);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
    });
    const refundCalls = stripeCalls.filter((call) => call.path === "/refunds");
    expect(refundCalls.length).toBeGreaterThanOrEqual(1);
    expect(refundCalls.length).toBeLessThanOrEqual(2);
    expect(
      refundCalls.every(
        (call) =>
          call.headers[STRIPE_HEADERS_KEY] ===
          `admin-refund:${placed.orderId}:${key}`
      )
    ).toBe(true);
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 2500,
        refund_key: key,
        status: "succeeded",
        stripe_refund_id: "re_test_1",
      }),
    ]);
    expect(
      (await outboxRows()).filter(
        (row) =>
          row.kind === "admin_refund" || row.kind === "refund_confirmation"
      )
    ).toHaveLength(2);
    expect(await outboxRows()).toHaveLength(paidOutboxCount + 2);
  });

  it("absorbs an early full-refund webhook into a pending claim without double counting or restoration", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await seedWorkshop({
      capacity: 4,
      id: "ws-1",
      price: 25,
      title: "Mending Lab",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    await addCart("buyer", "ws-1", 1, "cart-ws");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_race", "checkout.session.completed", {
        amount_total: 12_500,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_race_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    const paidOutboxCount = (await outboxRows()).length;

    const key = crypto.randomUUID();
    const claimId = "claim-race";
    const nowMs = Date.now();
    await run(
      "insert into order_refunds(id,order_id,refund_key,amount_cents,status,stripe_refund_id,stripe_status,created_at,updated_at) values(?,?,?,?,?,?,?,?,?)",
      claimId,
      placed.orderId,
      key,
      12_500,
      "pending",
      null,
      null,
      nowMs,
      nowMs
    );
    const stripeRefund = {
      amount: 12_500,
      charge: "ch_test_refund",
      id: "re_race_1",
      metadata: {
        claimId,
        orderId: placed.orderId,
        refundKey: key,
      },
      object: "refund",
      payment_intent: "pi_race_1",
      status: "succeeded",
    };
    refundsById.set("re_race_1", stripeRefund);
    idempotentRefunds.set(
      `admin-refund:${placed.orderId}:${key}`,
      stripeRefund
    );

    // The webhook arrives before the admin response records the Stripe refund
    // id (and without metadata/amount on the refund entry). The handler
    // resolves the pending claim against Stripe's refund list and books the
    // refund on the claim instead of double counting it as an external refund.
    const earlyWebhook = await deliverWebhookRaw({
      data: {
        object: {
          amount_refunded: 12_500,
          id: "ch_test_race",
          metadata: { orderId: placed.orderId },
          object: "charge",
          payment_intent: "pi_race_1",
          refunds: { data: [{ id: "re_race_1" }] },
        },
      },
      id: "evt_charge_race_early",
      livemode: false,
      type: "charge.refunded",
    });
    expect(earlyWebhook.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
    });
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 12_500,
        id: claimId,
        refund_key: key,
        status: "succeeded",
        stripe_refund_id: "re_race_1",
      }),
    ]);
    const earlyOutbox = await outboxRows();
    expect(earlyOutbox).toHaveLength(paidOutboxCount + 2);

    const adminResponse = await refund(placed.orderId, { refundKey: key });
    expect(adminResponse).toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
    });
    // The claim was already finalized by the webhook, so no refund request is
    // issued and the ledger stays at a single succeeded row.
    const refundCalls = stripeCalls.filter((call) => call.path === "/refunds");
    expect(refundCalls).toHaveLength(0);
    expect(
      stripeCalls.some(
        (call) =>
          call.method === "GET" &&
          call.path === "/refunds?payment_intent=pi_race_1&limit=100"
      )
    ).toBe(true);
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 12_500,
        id: claimId,
        refund_key: key,
        status: "succeeded",
        stripe_refund_id: "re_race_1",
      }),
    ]);
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "refunded", status: "cancelled" }]);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(2);
    expect(await outboxRows()).toHaveLength(earlyOutbox.length);

    // Replaying the same refund from a new webhook event id is still a no-op.
    const duplicateWebhook = await deliverWebhookRaw({
      data: {
        object: {
          amount_refunded: 12_500,
          id: "ch_test_race",
          metadata: { orderId: placed.orderId },
          object: "charge",
          payment_intent: "pi_race_1",
          refunds: { data: [{ id: "re_race_1" }] },
        },
      },
      id: "evt_charge_race_duplicate",
      livemode: false,
      type: "charge.refunded",
    });
    expect(duplicateWebhook.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
    });
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(2);
    expect(await outboxRows()).toHaveLength(earlyOutbox.length);
  });

  it("reconciles external refunds, out-of-order cumulative webhooks, and remaining admin capacity", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await seedWorkshop({
      capacity: 4,
      id: "ws-1",
      price: 25,
      title: "Mending Lab",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    await addCart("buyer", "ws-1", 1, "cart-ws");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_external", "checkout.session.completed", {
        amount_total: 12_500,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_external_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    const paidOutboxCount = (await outboxRows()).length;

    const externalChargeRefund = (
      eventId: string,
      data: {
        amount: number;
        cumulative: number;
        refundId: string;
        refundKey: string;
      }
    ) =>
      deliverWebhookRaw({
        data: {
          object: {
            amount_refunded: data.cumulative,
            id: "ch_test_external",
            metadata: { orderId: placed.orderId },
            object: "charge",
            payment_intent: "pi_external_1",
            refunds: {
              data: [
                {
                  amount: data.amount,
                  id: data.refundId,
                  metadata: {
                    orderId: placed.orderId,
                    refundKey: data.refundKey,
                  },
                },
              ],
            },
          },
        },
        id: eventId,
        livemode: false,
        type: "charge.refunded",
      });

    const externalFirst = await externalChargeRefund("evt_external_1", {
      amount: 2500,
      cumulative: 2500,
      refundId: "re_ext_1",
      refundKey: "external-1",
    });
    expect(externalFirst.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
    });
    const externalSecond = await externalChargeRefund("evt_external_2", {
      amount: 2500,
      cumulative: 5000,
      refundId: "re_ext_2",
      refundKey: "external-2",
    });
    expect(externalSecond.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 50,
    });
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect((await getProduct("ws-1"))?.quantity).toBe(3);
    expect(
      (await refundRows(placed.orderId)).map((row) => ({
        amount_cents: row.amount_cents,
        refund_key: row.refund_key,
        status: row.status,
      }))
    ).toEqual([
      {
        amount_cents: 2500,
        refund_key: "stripe:re_ext_1",
        status: "succeeded",
      },
      {
        amount_cents: 2500,
        refund_key: "stripe:re_ext_2",
        status: "succeeded",
      },
    ]);
    const outboxAfterExternal = await outboxRows();
    expect(outboxAfterExternal).toHaveLength(paidOutboxCount + 4);

    // Out-of-order older cumulative webhook and a duplicate event id are no-ops.
    const olderAfterNewer = await externalChargeRefund("evt_external_older", {
      amount: 2500,
      cumulative: 2500,
      refundId: "re_ext_1",
      refundKey: "external-1",
    });
    expect(olderAfterNewer.status).toBe(200);
    const duplicateExternal = await externalChargeRefund("evt_external_2", {
      amount: 2500,
      cumulative: 5000,
      refundId: "re_ext_2",
      refundKey: "external-2",
    });
    expect(duplicateExternal.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 50,
    });
    expect(await outboxRows()).toHaveLength(outboxAfterExternal.length);

    const finalRefund = await refund(placed.orderId);
    expect(finalRefund).toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
    });
    const refundCalls = stripeCalls.filter((call) => call.path === "/refunds");
    expect(refundCalls).toHaveLength(1);
    expect(refundCalls[0]?.body?.get("amount")).toBe("7500");
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      await queryAll(
        "select status, payment_status from event_registrations where order_id=?",
        placed.orderId
      )
    ).toEqual([{ payment_status: "refunded", status: "cancelled" }]);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(2);
    expect(await refundRows(placed.orderId)).toHaveLength(3);

    const outboxAfterFull = await outboxRows();
    expect(outboxAfterFull).toHaveLength(paidOutboxCount + 6);
    const latePartial = await externalChargeRefund(
      "evt_external_late_partial",
      {
        amount: 2500,
        cumulative: 2500,
        refundId: "re_ext_1",
        refundKey: "external-1",
      }
    );
    expect(latePartial.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "refunded",
      refundedAmount: 125,
      reservationStatus: "released",
    });
    expect((await getProduct("coat"))?.quantity).toBe(4);
    expect((await getProduct("ws-1"))?.quantity).toBe(4);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(2);
    expect(await outboxRows()).toHaveLength(outboxAfterFull.length);
  });

  it("reconciles paid and expired sessions via sync and guards cancel/cancel-status ownership", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 30,
      quantity: 3,
      title: "Cropped Jacket",
    });
    await addCart("buyer", "coat", 1, "cart-coat");

    const first = await placeOrder("buyer");
    const firstSession = sessions.get("cs_test_1");
    expect(firstSession).toBeDefined();
    if (firstSession) {
      firstSession.status = "complete";
      firstSession.payment_status = "paid";
      firstSession.payment_intent = "pi_sync_1";
    }
    const synced = await Reflect.apply(syncCheckoutSession, null, [
      {
        context: sessionContext("buyer"),
        data: { orderId: first.orderId, sessionId: "cs_test_1" },
      },
    ]);
    expect(synced).toMatchObject({
      orderId: first.orderId,
      orderStatus: "confirmed",
      paymentStatus: "paid",
      reservationStatus: "committed",
    });
    expect(await getOrder(first.orderId)).toMatchObject({
      paymentStatus: "paid",
      reservationStatus: "committed",
      stripePaymentIntentId: "pi_sync_1",
    });
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(0);
    expect((await outboxRows()).map((row) => row.kind)).toEqual([
      "admin_new_order",
      "order_confirmation",
    ]);

    // The later webhook for the already-synced session is a deduped no-op.
    const lateWebhook = await deliverWebhookRaw(
      checkoutEvent("evt_sync_paid", "checkout.session.completed", {
        amount_total: 3000,
        id: "cs_test_1",
        metadata: { orderId: first.orderId },
        payment_intent: "pi_sync_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    expect(lateWebhook.status).toBe(200);
    expect(await outboxRows()).toHaveLength(2);

    // Non-owner cannot read checkout status.
    await expect(
      Reflect.apply(getCheckoutOrderStatus, null, [
        {
          context: sessionContext("intruder"),
          data: { orderId: first.orderId },
        },
      ])
    ).rejects.toThrow("Unauthorized");
    expect(
      await Reflect.apply(getCheckoutOrderStatus, null, [
        { context: sessionContext("buyer"), data: { orderId: first.orderId } },
      ])
    ).toMatchObject({ paymentStatus: "paid" });
    await expect(
      Reflect.apply(syncCheckoutSession, null, [
        {
          context: sessionContext("intruder"),
          data: { orderId: first.orderId, sessionId: "cs_test_1" },
        },
      ])
    ).rejects.toThrow("Unauthorized");

    // Expired session synced from the return URL releases the reservation.
    await addCart("buyer", "coat", 1);
    const second = await placeOrder("buyer");
    const secondSession = sessions.get("cs_test_2");
    expect(secondSession).toBeDefined();
    if (secondSession) {
      secondSession.status = "expired";
      secondSession.payment_status = "unpaid";
    }
    const syncExpired = await Reflect.apply(syncCheckoutSession, null, [
      {
        context: sessionContext("buyer"),
        data: { orderId: second.orderId, sessionId: "cs_test_2" },
      },
    ]);
    expect(syncExpired).toMatchObject({
      orderStatus: "cancelled",
      paymentFailureReason: "Checkout session expired",
      paymentStatus: "cancelled",
      reservationStatus: "released",
    });
    expect((await getProduct("coat"))?.quantity).toBe(2);
    expect(
      (await queryAll("select id from cart_items where user_id='buyer'")).length
    ).toBe(1);
    expect(await outboxRows()).toHaveLength(2);

    // If expiring fails because the session already completed, cancelCheckout
    // retrieves the session and commits the paid order instead of releasing it.
    const third = await placeOrder("buyer");
    const thirdSession = sessions.get("cs_test_3");
    expect(thirdSession).toBeDefined();
    if (thirdSession) {
      thirdSession.status = "complete";
      thirdSession.payment_status = "paid";
      thirdSession.payment_intent = "pi_cancel_race";
    }
    nextExpireError = { message: "Session already complete", status: 400 };
    const cancelRace = await Reflect.apply(cancelCheckout, null, [
      { context: sessionContext("buyer"), data: { orderId: third.orderId } },
    ]);
    expect(cancelRace).toMatchObject({
      orderId: third.orderId,
      orderStatus: "confirmed",
      paymentStatus: "paid",
      reservationStatus: "committed",
    });
    expect(
      stripeCalls.some(
        (call) =>
          call.method === "POST" &&
          call.path === "/checkout/sessions/cs_test_3/expire"
      )
    ).toBe(true);
    expect(await outboxRows()).toHaveLength(4);
    expect((await getProduct("coat"))?.quantity).toBe(1);

    // A different signed-in user cannot cancel someone else's checkout.
    await addCart("buyer", "coat", 1);
    const fourth = await placeOrder("buyer");
    await expect(
      Reflect.apply(cancelCheckout, null, [
        {
          context: sessionContext("intruder"),
          data: { orderId: fourth.orderId },
        },
      ])
    ).rejects.toThrow("Unauthorized");
    expect(await getOrder(fourth.orderId)).toMatchObject({
      paymentStatus: "unpaid",
      reservationStatus: "reserved",
    });
    expect(await outboxRows()).toHaveLength(4);
  });

  it("extends a lapsed checkout expiry instead of replaying a past expires_at", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 20,
      quantity: 3,
      title: "Linen Blazer",
    });
    await addCart("buyer", "coat", 1, "cart-coat");
    const key = crypto.randomUUID();
    const first = await placeOrder("buyer", key);
    expect(first.checkoutUrl).toContain("cs_test_1");

    await run(
      "update orders set payment_status='failed', reservation_status='reserved', stripe_checkout_url=null, stripe_checkout_expires_at=? where id=?",
      Date.now() - 60_000,
      first.orderId
    );
    const resumed = await placeOrder("buyer", key);
    expect(resumed.orderId).toBe(first.orderId);
    expect(resumed.checkoutUrl).toContain("https://checkout.stripe.com/");
    const sessionCalls = stripeCalls.filter(
      (call) => call.path === "/checkout/sessions"
    );
    expect(sessionCalls).toHaveLength(2);
    const expiresAt = Number(sessionCalls[1]?.body?.get("expires_at"));
    expect(expiresAt).toBeGreaterThanOrEqual(
      Math.floor(Date.now() / 1000) + 30 * 60
    );
    expect((await getProduct("coat"))?.quantity).toBe(2);
  });

  it("keeps the reservation when Stripe cannot confirm the session expired", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 20,
      quantity: 2,
      title: "Wool Vest",
    });
    await addCart("buyer", "coat", 1, "cart-coat");
    const placed = await placeOrder("buyer");
    nextExpireError = { message: "Temporary failure", status: 503 };

    await expect(
      Reflect.apply(cancelCheckout, null, [
        { context: sessionContext("buyer"), data: { orderId: placed.orderId } },
      ])
    ).rejects.toThrow("Could not cancel checkout session");
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "unpaid",
      reservationStatus: "reserved",
      status: "pending",
    });
    expect((await getProduct("coat"))?.quantity).toBe(1);
    expect(
      await queryAll("select id from cart_items where user_id='buyer'")
    ).toHaveLength(1);
  });

  it("rejects malformed charge.refunded events so Stripe retries them", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 40,
      quantity: 2,
      title: "Silk Blouse",
    });
    await addCart("buyer", "coat", 1, "cart-coat");
    const placed = await placeOrder("buyer");
    const paid = await deliverWebhookRaw(
      checkoutEvent("evt_paid_malformed", "checkout.session.completed", {
        amount_total: 4000,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_ref_malformed",
        payment_status: "paid",
        status: "complete",
      })
    );
    expect(paid.status).toBe(200);

    const malformed = await deliverWebhookRaw({
      data: {
        object: {
          id: "ch_ref_malformed",
          metadata: { orderId: placed.orderId },
          object: "charge",
          payment_intent: "pi_ref_malformed",
          refunds: { data: [] },
        },
      },
      id: "evt_bad_refund",
      livemode: false,
      type: "charge.refunded",
    });
    expect(malformed.status).toBe(500);
    expect(
      await queryAll(
        "select id from payment_webhook_events where id='evt_bad_refund'"
      )
    ).toEqual([]);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "paid",
      refundedAmount: 0,
    });
  });

  it("enforces checkout ownership when Stripe is not configured", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 30,
      quantity: 2,
      title: "Cashmere Scarf",
    });
    await addCart("buyer", "coat", 1, "cart-coat");
    const placed = await placeOrder("buyer");
    const originalKey = hoisted.env.STRIPE_SECRET_KEY;
    hoisted.env.STRIPE_SECRET_KEY = "";
    try {
      await expect(
        Reflect.apply(syncCheckoutSession, null, [
          {
            context: sessionContext("intruder"),
            data: { orderId: placed.orderId, sessionId: "cs_test_1" },
          },
        ])
      ).rejects.toThrow("Unauthorized");
      await expect(
        Reflect.apply(getCheckoutOrderStatus, null, [
          {
            context: sessionContext("buyer"),
            data: { orderId: placed.orderId },
          },
        ])
      ).resolves.toMatchObject({ paymentStatus: "unpaid" });
    } finally {
      hoisted.env.STRIPE_SECRET_KEY = originalKey;
    }
  });

  it("cascades pending workshop registrations when a pending order is deleted", async () => {
    await seedUser("buyer");
    await seedWorkshop({
      capacity: 3,
      id: "ws-delete",
      price: 25,
      title: "Pattern Drafting",
    });
    await addCart("buyer", "ws-delete", 1, "cart-ws-delete");
    const placed = await placeOrder("buyer");
    expect((await getProduct("ws-delete"))?.quantity).toBe(2);
    expect(
      await queryAll(
        "select id from event_registrations where order_id=?",
        placed.orderId
      )
    ).toHaveLength(1);

    await run("delete from orders where id=?", placed.orderId);
    expect(await queryAll("select id from event_registrations")).toEqual([]);
    expect((await getProduct("ws-delete"))?.quantity).toBe(3);
  });

  it("reopens a failed claim when Stripe later reports it succeeded and audits once", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await addCart("buyer", "coat", 1, "cart-coat");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_reopen", "checkout.session.completed", {
        amount_total: 5000,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_reopen_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    vi.mocked(auditAction).mockClear();
    const key = crypto.randomUUID();
    const nowMs = Date.now();
    await run(
      "insert into order_refunds(id,order_id,refund_key,amount_cents,status,stripe_refund_id,stripe_status,last_error,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?)",
      "claim-reopen",
      placed.orderId,
      key,
      2500,
      "failed",
      "re_reopened",
      "failed",
      "misclassified",
      nowMs,
      nowMs
    );
    const refundEvent = (id: string) => ({
      data: {
        object: {
          amount: 2500,
          id: "re_reopened",
          metadata: {
            claimId: "claim-reopen",
            orderId: placed.orderId,
            refundKey: key,
          },
          object: "refund",
          payment_intent: "pi_reopen_1",
          status: "succeeded",
        },
      },
      id,
      livemode: false,
      type: "refund.updated",
    });
    const refundWebhook = await deliverWebhookRaw(
      refundEvent("evt_refund_reopened")
    );
    expect(refundWebhook.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
    });
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 2500,
        id: "claim-reopen",
        status: "succeeded",
        stripe_refund_id: "re_reopened",
      }),
    ]);
    expect(vi.mocked(auditAction)).toHaveBeenCalledTimes(1);
    const replay = await deliverWebhookRaw(
      refundEvent("evt_refund_reopened_duplicate")
    );
    expect(replay.status).toBe(200);
    expect(vi.mocked(auditAction)).toHaveBeenCalledTimes(1);
  });

  it("adopts an existing Stripe refund after an ambiguous idempotency error", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 2,
      title: "Wool Coat",
    });
    await addCart("buyer", "coat", 1, "cart-coat");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_ambiguous", "checkout.session.completed", {
        amount_total: 5000,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_ambiguous_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    vi.mocked(auditAction).mockClear();
    const key = crypto.randomUUID();
    refundsById.set("re_ambiguous_existing", {
      amount: 2500,
      charge: "ch_test_refund",
      id: "re_ambiguous_existing",
      metadata: { orderId: placed.orderId, refundKey: key },
      object: "refund",
      payment_intent: "pi_ambiguous_1",
      status: "succeeded",
    });
    nextRefundError = {
      code: "idempotency_error",
      message:
        "Keys for idempotent requests can only be used with the same parameters they were first used with.",
      status: 400,
      type: "idempotency_error",
    };
    const result = await refund(placed.orderId, {
      amountCents: 2500,
      refundKey: key,
    });
    expect(result).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
    });
    // Only the original rejected POST is sent; the refund is adopted from the
    // list endpoint instead of being retried with a fresh key.
    expect(stripeCalls.filter((call) => call.path === "/refunds")).toHaveLength(
      1
    );
    expect(await refundRows(placed.orderId)).toEqual([
      expect.objectContaining({
        amount_cents: 2500,
        refund_key: key,
        status: "succeeded",
        stripe_refund_id: "re_ambiguous_existing",
      }),
    ]);
    expect(vi.mocked(auditAction)).toHaveBeenCalledTimes(1);
  });

  it("ignores failed charge refund entries and applies cumulative deltas when the list is truncated", async () => {
    await seedUser("buyer");
    await seedProduct({
      id: "coat",
      price: 50,
      quantity: 4,
      title: "Wool Coat",
    });
    await addCart("buyer", "coat", 2, "cart-coat");
    const placed = await placeOrder("buyer");
    await deliverWebhookRaw(
      checkoutEvent("evt_paid_status", "checkout.session.completed", {
        amount_total: 10_000,
        id: "cs_test_1",
        metadata: { orderId: placed.orderId },
        payment_intent: "pi_status_1",
        payment_status: "paid",
        status: "complete",
      })
    );
    const mixed = await deliverWebhookRaw({
      data: {
        object: {
          amount_refunded: 2500,
          id: "ch_status",
          metadata: { orderId: placed.orderId },
          object: "charge",
          payment_intent: "pi_status_1",
          refunds: {
            data: [
              {
                amount: 2500,
                id: "re_ok",
                metadata: { orderId: placed.orderId },
                status: "succeeded",
              },
              {
                amount: 2500,
                id: "re_bad",
                metadata: { orderId: placed.orderId },
                status: "failed",
              },
            ],
          },
        },
      },
      id: "evt_mixed_refund_entries",
      livemode: false,
      type: "charge.refunded",
    });
    expect(mixed.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 25,
    });
    expect(
      (await refundRows(placed.orderId)).map((row) => ({
        amount_cents: row.amount_cents,
        refund_key: row.refund_key,
        status: row.status,
      }))
    ).toEqual([
      { amount_cents: 2500, refund_key: "stripe:re_ok", status: "succeeded" },
    ]);
    expect((await getProduct("coat"))?.quantity).toBe(2);

    const truncated = await deliverWebhookRaw({
      data: {
        object: {
          amount_refunded: 5000,
          id: "ch_status",
          metadata: { orderId: placed.orderId },
          object: "charge",
          payment_intent: "pi_status_1",
          refunds: {
            data: [
              {
                amount: 2500,
                id: "re_ok",
                metadata: { orderId: placed.orderId },
                status: "succeeded",
              },
            ],
            has_more: true,
          },
        },
      },
      id: "evt_truncated_refund_entries",
      livemode: false,
      type: "charge.refunded",
    });
    expect(truncated.status).toBe(200);
    expect(await getOrder(placed.orderId)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 50,
    });
    expect(
      (await refundRows(placed.orderId)).map((row) => row.amount_cents)
    ).toEqual(expect.arrayContaining([2500, 2500]));
  });
});
