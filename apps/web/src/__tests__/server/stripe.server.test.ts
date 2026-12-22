/* oxlint-disable import/first */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
}));

vi.mock("@reluxury/env/server", () => ({ env: hoisted.env }));

import { parseCheckoutSearch } from "@/lib/checkout-search";
import {
  assertStripeKey,
  assertStripeTestKey,
  buildStripeCheckoutLineItems,
  createStripeCheckoutSession,
  createStripeRefund,
  expireStripeCheckoutSession,
  getStripeAppUrl,
  getStripeMode,
  getStripeSecretKey,
  getStripeWebhookSecret,
  isDefinitiveStripeRejection,
  isStripeConfigured,
  isStripeEventModeAllowed,
  isStripeLiveKey,
  listStripeRefunds,
  retrieveStripeCheckoutSession,
  signStripeWebhookPayload,
  STRIPE_API_BASE,
  StripeRequestError,
  toStripeForm,
  verifyStripeWebhookSignature,
} from "@/lib/stripe";

const TEST_KEY = "sk_test_reluxury_unit_key";

function resetEnv(values: Record<string, string | undefined> = {}) {
  for (const key of Object.keys(hoisted.env)) {
    Reflect.deleteProperty(hoisted.env, key);
  }
  Object.assign(hoisted.env, values);
}

function jsonResponse(body: unknown, status = 200) {
  return Response.json(body, { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Stripe configuration and test-mode guard", () => {
  beforeEach(() => {
    resetEnv();
  });

  it("only enables Stripe for test secret keys", () => {
    expect(isStripeConfigured()).toBe(false);

    resetEnv({ STRIPE_SECRET_KEY: "sk_live_should_never_be_used" });
    expect(isStripeConfigured()).toBe(false);
    expect(() => assertStripeTestKey("sk_live_should_never_be_used")).toThrow(
      "Stripe test secret key is required"
    );

    resetEnv({ STRIPE_SECRET_KEY: TEST_KEY });
    expect(isStripeConfigured()).toBe(true);
    expect(getStripeSecretKey()).toBe(TEST_KEY);

    resetEnv({ STRIPE_SECRET_KEY: "rk_test_restricted" });
    expect(isStripeConfigured()).toBe(true);
    expect(() => assertStripeTestKey("rk_test_restricted")).not.toThrow();
    expect(() => assertStripeTestKey("")).toThrow(
      "Stripe test secret key is required"
    );
    expect(() => assertStripeTestKey("pk_test_public")).toThrow(
      "Stripe test secret key is required"
    );
  });

  it("only enables live Stripe for live keys in live mode", () => {
    resetEnv({ STRIPE_MODE: "live", STRIPE_SECRET_KEY: "rk_live_restricted" });
    expect(getStripeMode()).toBe("live");
    expect(isStripeLiveKey("rk_live_restricted")).toBe(true);
    expect(isStripeLiveKey("sk_live_secret")).toBe(true);
    expect(isStripeLiveKey(TEST_KEY)).toBe(false);
    expect(isStripeConfigured()).toBe(true);
    expect(() => assertStripeKey("rk_live_restricted")).not.toThrow();
    expect(() => assertStripeKey(TEST_KEY)).toThrow(
      "Stripe live secret key is required in live mode"
    );
    expect(() => assertStripeKey("pk_live_public")).toThrow(
      "Stripe live secret key is required in live mode"
    );

    resetEnv({ STRIPE_MODE: "live", STRIPE_SECRET_KEY: TEST_KEY });
    expect(isStripeConfigured()).toBe(false);

    resetEnv({ STRIPE_MODE: "live" });
    expect(isStripeConfigured()).toBe(false);
  });

  it("keeps non-live stages on test keys and test-mode events only", () => {
    resetEnv({ STRIPE_SECRET_KEY: TEST_KEY });
    expect(getStripeMode()).toBe("test");
    expect(isStripeConfigured()).toBe(true);
    expect(() => assertStripeKey(TEST_KEY)).not.toThrow();
    expect(() => assertStripeKey("sk_live_secret")).toThrow(
      "Stripe test secret key is required"
    );
    expect(isStripeEventModeAllowed(false)).toBe(true);
    expect(isStripeEventModeAllowed()).toBe(true);
    expect(isStripeEventModeAllowed(true)).toBe(false);

    resetEnv({ STRIPE_MODE: "live" });
    expect(isStripeEventModeAllowed(true)).toBe(true);
    expect(isStripeEventModeAllowed(false)).toBe(false);
    expect(isStripeEventModeAllowed()).toBe(false);
  });

  it("reads the webhook secret and resolves the app URL", () => {
    resetEnv({ STRIPE_WEBHOOK_SECRET: "whsec_unit" });
    expect(getStripeWebhookSecret()).toBe("whsec_unit");

    resetEnv();
    expect(getStripeAppUrl()).toBe("http://localhost:3000");

    resetEnv({ BETTER_AUTH_URL: "https://pr-1.reluxury.shop///" });
    expect(getStripeAppUrl()).toBe("https://pr-1.reluxury.shop");

    resetEnv({ BETTER_AUTH_URL: "", CORS_ORIGIN: "https://cors.example/" });
    expect(getStripeAppUrl()).toBe("https://cors.example");
  });
});

describe("Stripe request builders", () => {
  it("builds form bodies while keeping meaningful falsy values", () => {
    const form = toStripeForm({
      empty: "",
      falseValue: false,
      missing: undefined,
      nil: null,
      number: 0,
      text: "hello",
    });
    expect([...form.entries()]).toEqual([
      ["empty", ""],
      ["falseValue", "false"],
      ["number", "0"],
      ["text", "hello"],
    ]);
  });

  it("converts server prices to cents and appends shipping only when charged", () => {
    expect(
      buildStripeCheckoutLineItems({
        items: [
          { price: 19.99, quantity: 2, title: "Silk Scarf" },
          { price: 0, quantity: 1, title: "Free Workshop" },
        ],
        shippingCost: 12.5,
      })
    ).toEqual([
      { quantity: 2, title: "Silk Scarf", unitAmountCents: 1999 },
      { quantity: 1, title: "Free Workshop", unitAmountCents: 0 },
      { quantity: 1, title: "Shipping", unitAmountCents: 1250 },
    ]);

    expect(
      buildStripeCheckoutLineItems({
        items: [{ price: 45, quantity: 1, title: "Workshop" }],
        shippingCost: 0,
      })
    ).toEqual([{ quantity: 1, title: "Workshop", unitAmountCents: 4500 }]);
  });
});

describe("Stripe webhook signatures", () => {
  const secret = "whsec_unit_secret";
  const payload = JSON.stringify({
    data: { object: { id: "cs_test_1" } },
    id: "evt_1",
    type: "checkout.session.completed",
  });
  const nowSeconds = 1_800_000_000;

  it("accepts a valid signature and rejects tampering", async () => {
    const header = await signStripeWebhookPayload({
      payload,
      secret,
      timestamp: nowSeconds,
    });
    await expect(
      verifyStripeWebhookSignature({
        header,
        nowMs: nowSeconds * 1000,
        payload,
        secret,
      })
    ).resolves.toBe(true);
    await expect(
      verifyStripeWebhookSignature({
        header,
        nowMs: nowSeconds * 1000,
        payload: `${payload} `,
        secret,
      })
    ).resolves.toBe(false);
    await expect(
      verifyStripeWebhookSignature({
        header,
        nowMs: nowSeconds * 1000,
        payload,
        secret: "whsec_other",
      })
    ).resolves.toBe(false);
  });

  it("rejects stale timestamps outside tolerance and accepts the boundary", async () => {
    const header = await signStripeWebhookPayload({
      payload,
      secret,
      timestamp: nowSeconds - 301,
    });
    await expect(
      verifyStripeWebhookSignature({
        header,
        nowMs: nowSeconds * 1000,
        payload,
        secret,
      })
    ).resolves.toBe(false);

    const boundary = await signStripeWebhookPayload({
      payload,
      secret,
      timestamp: nowSeconds - 300,
    });
    await expect(
      verifyStripeWebhookSignature({
        header: boundary,
        nowMs: nowSeconds * 1000,
        payload,
        secret,
      })
    ).resolves.toBe(true);
  });

  it("supports rotated signatures and rejects malformed headers", async () => {
    const header = await signStripeWebhookPayload({
      payload,
      secret,
      timestamp: nowSeconds,
    });
    const [, signature] = header.split("v1=");
    const rotated = `t=${nowSeconds},v1=${"0".repeat(signature.length)},v1=${signature}`;
    await expect(
      verifyStripeWebhookSignature({
        header: rotated,
        nowMs: nowSeconds * 1000,
        payload,
        secret,
      })
    ).resolves.toBe(true);

    for (const badHeader of [null, "", "garbage", `t=abc,v1=${signature}`]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential assertions
      expect(
        await verifyStripeWebhookSignature({
          header: badHeader,
          nowMs: nowSeconds * 1000,
          payload,
          secret,
        })
      ).toBe(false);
    }
    await expect(
      verifyStripeWebhookSignature({
        header,
        nowMs: nowSeconds * 1000,
        payload,
        secret: "",
      })
    ).resolves.toBe(false);
  });
});

describe("Stripe API client", () => {
  beforeEach(() => {
    resetEnv({ STRIPE_SECRET_KEY: TEST_KEY });
  });

  it("creates a hosted Checkout session from server-built line items", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        amount_total: 14_500,
        expires_at: 1_800_000_000,
        id: "cs_test_123",
        metadata: { orderId: "ord_1" },
        payment_intent: null,
        payment_status: "unpaid",
        status: "open",
        url: "https://checkout.stripe.com/c/pay/cs_test_123",
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const session = await createStripeCheckoutSession({
      appUrl: "https://pr-1.reluxury.shop/",
      customerEmail: "buyer@example.invalid",
      expiresAtSeconds: 1_800_000_000,
      idempotencyKey: "checkout-session:ord_1:1800000000",
      lineItems: buildStripeCheckoutLineItems({
        items: [{ price: 72.5, quantity: 2, title: "Wool Coat" }],
        shippingCost: 0,
      }),
      metadata: { orderId: "ord_1", orderNumber: "RLX-1" },
      orderId: "ord_1",
      orderNumber: "RLX-1",
    });
    expect(session.id).toBe("cs_test_123");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${STRIPE_API_BASE}/checkout/sessions`);
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${TEST_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": "checkout-session:ord_1:1800000000",
    });
    const form = new URLSearchParams(String(init.body));
    expect(form.get("mode")).toBe("payment");
    expect(form.get("client_reference_id")).toBe("ord_1");
    expect(form.get("customer_email")).toBe("buyer@example.invalid");
    expect(form.get("expires_at")).toBe("1800000000");
    expect(form.get("success_url")).toBe(
      "https://pr-1.reluxury.shop/checkout?success=1&orderId=ord_1&session_id={CHECKOUT_SESSION_ID}"
    );
    expect(form.get("cancel_url")).toBe(
      "https://pr-1.reluxury.shop/checkout?canceled=1&orderId=ord_1"
    );
    expect(form.get("metadata[orderId]")).toBe("ord_1");
    expect(form.get("metadata[orderNumber]")).toBe("RLX-1");
    expect(form.get("payment_intent_data[metadata][orderId]")).toBe("ord_1");
    expect(form.get("line_items[0][price_data][currency]")).toBe("usd");
    expect(form.get("line_items[0][price_data][product_data][name]")).toBe(
      "Wool Coat"
    );
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("7250");
    expect(form.get("line_items[0][quantity]")).toBe("2");
    expect(form.has("line_items[1][price_data][unit_amount]")).toBe(false);
  });

  it("refuses live keys and missing keys before making a network request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    resetEnv({ STRIPE_SECRET_KEY: "sk_live_forbidden" });
    await expect(retrieveStripeCheckoutSession("cs_test_1")).rejects.toThrow(
      "Stripe test secret key is required"
    );

    resetEnv();
    await expect(retrieveStripeCheckoutSession("cs_test_1")).rejects.toThrow(
      "Stripe is not configured"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends live keys in live mode", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ id: "cs_live_1" }));
    vi.stubGlobal("fetch", fetchMock);

    resetEnv({ STRIPE_MODE: "live", STRIPE_SECRET_KEY: "sk_live_unit" });
    await expect(
      retrieveStripeCheckoutSession("cs_live_1")
    ).resolves.toMatchObject({ id: "cs_live_1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as
      | { headers?: Record<string, string> }
      | undefined;
    expect(init?.headers?.Authorization).toBe("Bearer sk_live_unit");
  });

  it("surfaces Stripe API errors with status and message", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ error: { message: "No such checkout session" } }, 404)
        )
    );
    await expect(
      retrieveStripeCheckoutSession("cs_test_missing")
    ).rejects.toThrow("Stripe request failed (404): No such checkout session");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("not json", { status: 500 }))
    );
    await expect(retrieveStripeCheckoutSession("cs_test_1")).rejects.toThrow(
      "Stripe request failed (500): Unknown error"
    );
  });

  it("retrieves, expires, and refunds with the right endpoints and headers", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith("/expire")) {
        return Promise.resolve(
          jsonResponse({ id: "cs_test_1", status: "expired" })
        );
      }
      if (url.endsWith("/refunds")) {
        return Promise.resolve(jsonResponse({ amount: 2500, id: "re_test_1" }));
      }
      return Promise.resolve(jsonResponse({ id: "cs_test_1", status: "open" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    await retrieveStripeCheckoutSession("cs_test_1");
    await expireStripeCheckoutSession("cs_test_1");
    await createStripeRefund({
      amountCents: 2500,
      idempotencyKey: "admin-refund:ord_1:key_1",
      orderId: "ord_1",
      paymentIntentId: "pi_test_1",
    });

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      `${STRIPE_API_BASE}/checkout/sessions/cs_test_1`,
      `${STRIPE_API_BASE}/checkout/sessions/cs_test_1/expire`,
      `${STRIPE_API_BASE}/refunds`,
    ]);
    const retrieveInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(retrieveInit.method).toBe("GET");
    expect(retrieveInit.headers).toEqual({
      Authorization: `Bearer ${TEST_KEY}`,
    });

    const expireInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(expireInit.method).toBe("POST");
    expect(String(expireInit.body)).toBe("");

    const refundInit = fetchMock.mock.calls[2]?.[1] as RequestInit;
    expect(refundInit.method).toBe("POST");
    expect(refundInit.headers).toMatchObject({
      "Idempotency-Key": "admin-refund:ord_1:key_1",
    });
    const refundForm = new URLSearchParams(String(refundInit.body));
    expect(refundForm.get("amount")).toBe("2500");
    expect(refundForm.get("payment_intent")).toBe("pi_test_1");
    expect(refundForm.get("metadata[orderId]")).toBe("ord_1");
    expect(refundForm.get("reason")).toBe("requested_by_customer");
  });

  it("paginates refund listings and classifies ambiguous Stripe failures", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ data: [{ id: "re_1" }], has_more: true })
      )
      .mockResolvedValueOnce(
        jsonResponse({ data: [{ id: "re_2" }], has_more: false })
      );
    vi.stubGlobal("fetch", fetchMock);
    const listed = await listStripeRefunds("pi_many");
    expect(listed.data.map((refund) => refund.id)).toEqual(["re_1", "re_2"]);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      `${STRIPE_API_BASE}/refunds?payment_intent=pi_many&limit=100`,
      `${STRIPE_API_BASE}/refunds?payment_intent=pi_many&limit=100&starting_after=re_1`,
    ]);

    expect(
      isDefinitiveStripeRejection(new StripeRequestError(400, "bad"))
    ).toBe(true);
    expect(
      isDefinitiveStripeRejection(new StripeRequestError(404, "missing"))
    ).toBe(true);
    expect(
      isDefinitiveStripeRejection(new StripeRequestError(408, "timeout"))
    ).toBe(false);
    expect(
      isDefinitiveStripeRejection(
        new StripeRequestError(400, "conflict", {
          code: "idempotency_error",
          type: "idempotency_error",
        })
      )
    ).toBe(false);
    expect(
      isDefinitiveStripeRejection(new StripeRequestError(409, "lock"))
    ).toBe(false);
    expect(
      isDefinitiveStripeRejection(new StripeRequestError(429, "rate"))
    ).toBe(false);
    expect(
      isDefinitiveStripeRejection(new StripeRequestError(500, "outage"))
    ).toBe(false);
    expect(isDefinitiveStripeRejection(new Error("network"))).toBe(false);
  });
});

describe("Checkout return search parsing", () => {
  it("coerces router-parsed numbers and booleans from Stripe return URLs", () => {
    expect(
      parseCheckoutSearch({
        orderId: "order-123",
        session_id: "cs_test_123",
        success: 1,
      })
    ).toEqual({
      orderId: "order-123",
      session_id: "cs_test_123",
      success: "1",
    });
    expect(
      parseCheckoutSearch({ canceled: 1, orderId: "order-123", unknown: "x" })
    ).toEqual({
      canceled: "1",
      orderId: "order-123",
    });
    expect(parseCheckoutSearch({})).toEqual({});
  });
});
