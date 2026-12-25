import {
  hmacSha256Hex,
  isStripeLiveKey,
  isStripeTestKey,
  STRIPE_API_BASE,
} from "@reluxury/auth/stripe-primitives";
import { env } from "@reluxury/env/server";

export {
  hmacSha256Hex,
  isStripeLiveKey,
  isStripeTestKey,
  STRIPE_API_BASE,
  STRIPE_WEBHOOK_TOLERANCE_SECONDS,
  verifyStripeWebhookSignature,
} from "@reluxury/auth/stripe-primitives";

export interface StripeCheckoutSession {
  amount_total: number | null;
  expires_at: number;
  id: string;
  metadata: Record<string, string> | null;
  payment_intent: string | null;
  payment_status: "paid" | "unpaid" | "no_payment_required";
  status: "complete" | "expired" | "open";
  url: string | null;
}

export interface StripeRefund {
  amount: number;
  charge: string | null;
  id: string;
  metadata?: Record<string, string> | null;
  payment_intent: string | null;
  status: string;
}

export interface StripeCheckoutLineItem {
  quantity: number;
  title: string;
  unitAmountCents: number;
}

function runtimeEnv(): Record<string, string | undefined> {
  return env as unknown as Record<string, string | undefined>;
}

export function getStripeSecretKey(): string {
  return runtimeEnv().STRIPE_SECRET_KEY ?? "";
}

export function getStripeWebhookSecret(): string {
  return runtimeEnv().STRIPE_WEBHOOK_SECRET ?? "";
}

export function getStripeAppUrl(): string {
  const candidates = [
    runtimeEnv().BETTER_AUTH_URL,
    runtimeEnv().CORS_ORIGIN,
    "http://localhost:3000",
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) {
      return candidate.replace(/\/+$/, "");
    }
  }
  return "http://localhost:3000";
}

/**
 * Production is the only stage allowed to talk to live Stripe. Preview and
 * local stages must never be able to charge real cards, and production must
 * never silently fall back to test mode.
 */
export function getStripeMode(): "live" | "test" {
  return runtimeEnv().STRIPE_MODE === "live" ? "live" : "test";
}

export function isStripeConfigured(): boolean {
  const key = getStripeSecretKey();
  return getStripeMode() === "live"
    ? isStripeLiveKey(key)
    : isStripeTestKey(key);
}

/**
 * Refuse a key whose mode does not match the stage before any Stripe request
 * is made. Production requires a live key; every other stage requires a test
 * key.
 */
export function assertStripeKey(key: string): void {
  if (getStripeMode() === "live") {
    if (!isStripeLiveKey(key)) {
      throw new Error("Stripe live secret key is required in live mode");
    }
    return;
  }
  assertStripeTestKey(key);
}

export function isStripeEventModeAllowed(livemode?: boolean): boolean {
  const live = livemode === true;
  return getStripeMode() === "live" ? live : !live;
}

/**
 * Test-key guard retained for callers that must stay in test mode regardless
 * of stage (for example test helpers).
 */
export function assertStripeTestKey(key: string): void {
  if (!isStripeTestKey(key)) {
    throw new Error("Stripe test secret key is required");
  }
}

export function toStripeForm(
  fields: Record<string, string | number | boolean | undefined | null>
): URLSearchParams {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) {
      form.set(key, String(value));
    }
  }
  return form;
}

export function buildStripeCheckoutLineItems(input: {
  items: { price: number; quantity: number; title: string }[];
  shippingCost: number;
}): StripeCheckoutLineItem[] {
  const lineItems = input.items.map((item) => ({
    quantity: item.quantity,
    title: item.title,
    unitAmountCents: Math.round(item.price * 100),
  }));
  if (input.shippingCost > 0) {
    lineItems.push({
      quantity: 1,
      title: "Shipping",
      unitAmountCents: Math.round(input.shippingCost * 100),
    });
  }
  return lineItems;
}

function appendLineItems(
  form: URLSearchParams,
  items: StripeCheckoutLineItem[]
): void {
  for (const [index, item] of items.entries()) {
    form.set(`line_items[${index}][price_data][currency]`, "usd");
    form.set(
      `line_items[${index}][price_data][product_data][name]`,
      item.title
    );
    form.set(
      `line_items[${index}][price_data][unit_amount]`,
      String(item.unitAmountCents)
    );
    form.set(`line_items[${index}][quantity]`, String(item.quantity));
  }
}

export class StripeRequestError extends Error {
  readonly code: string | null;
  readonly status: number;
  readonly type: string | null;

  constructor(
    status: number,
    message: string,
    options: { code?: string | null; type?: string | null } = {}
  ) {
    super(`Stripe request failed (${status}): ${message}`);
    this.name = "StripeRequestError";
    this.code = options.code ?? null;
    this.status = status;
    this.type = options.type ?? null;
  }
}

/**
 * Stripe definitively rejected the request itself, so the refund was not
 * created. Timeouts (408), contention (409/429), and idempotency conflicts
 * (which can mean an earlier request with the same key already succeeded) are
 * ambiguous and must be reconciled against Stripe before releasing capacity.
 */
export function isDefinitiveStripeRejection(error: unknown): boolean {
  if (!(error instanceof StripeRequestError)) {
    return false;
  }
  if (error.status < 400 || error.status >= 500) {
    return false;
  }
  if (error.status === 408 || error.status === 409 || error.status === 429) {
    return false;
  }
  return (
    error.type !== "idempotency_error" && error.code !== "idempotency_error"
  );
}

async function stripeRequest<T>(
  path: string,
  input: {
    body?: URLSearchParams;
    idempotencyKey?: string;
    method?: "GET" | "POST";
  } = {}
): Promise<T> {
  const key = getStripeSecretKey();
  if (!key) {
    throw new Error("Stripe is not configured");
  }
  assertStripeKey(key);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
  };
  if (input.idempotencyKey) {
    headers["Idempotency-Key"] = input.idempotencyKey;
  }
  if (input.body) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }

  const response = await fetch(`${STRIPE_API_BASE}${path}`, {
    body: input.body,
    headers,
    method: input.method ?? (input.body ? "POST" : "GET"),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await response.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string; type?: string };
  };
  if (!response.ok) {
    throw new StripeRequestError(
      response.status,
      json.error?.message ?? "Unknown error",
      { code: json.error?.code ?? null, type: json.error?.type ?? null }
    );
  }
  return json as T;
}

export async function createStripeCheckoutSession(input: {
  appUrl: string;
  customerEmail?: string;
  customerId?: string | null;
  expiresAtSeconds?: number;
  idempotencyKey: string;
  lineItems: StripeCheckoutLineItem[];
  metadata: Record<string, string>;
  orderId: string;
  orderNumber: string;
}): Promise<StripeCheckoutSession> {
  const baseUrl = input.appUrl.replace(/\/+$/, "");
  const customer = input.customerId?.trim() || null;
  const customerEmail = input.customerEmail?.trim() || null;
  if (!customer && !customerEmail) {
    throw new Error("Stripe Checkout requires a customer or email");
  }
  // Stripe rejects requests that set both `customer` and `customer_email`.
  // Signed-in shoppers use the trusted Stripe customer stored on their user
  // row; guest checkout keeps passing the email entered at checkout.
  const form = toStripeForm({
    cancel_url: `${baseUrl}/checkout?canceled=1&orderId=${encodeURIComponent(
      input.orderId
    )}`,
    client_reference_id: input.orderId,
    customer: customer ?? undefined,
    customer_email: customer ? undefined : (customerEmail ?? undefined),
    expires_at:
      input.expiresAtSeconds === undefined
        ? undefined
        : Math.max(
            input.expiresAtSeconds,
            Math.floor(Date.now() / 1000) + 31 * 60
          ),
    "metadata[orderId]": input.orderId,
    "metadata[orderNumber]": input.orderNumber,
    mode: "payment",
    "payment_intent_data[metadata][orderId]": input.orderId,
    "payment_intent_data[metadata][orderNumber]": input.orderNumber,
    success_url: `${baseUrl}/checkout?success=1&orderId=${encodeURIComponent(
      input.orderId
    )}&session_id={CHECKOUT_SESSION_ID}`,
  });
  for (const [key, value] of Object.entries(input.metadata)) {
    form.set(`metadata[${key}]`, value);
  }
  appendLineItems(form, input.lineItems);

  return stripeRequest<StripeCheckoutSession>("/checkout/sessions", {
    body: form,
    idempotencyKey: input.idempotencyKey,
  });
}

export async function retrieveStripeCheckoutSession(
  sessionId: string
): Promise<StripeCheckoutSession> {
  return stripeRequest<StripeCheckoutSession>(
    `/checkout/sessions/${encodeURIComponent(sessionId)}`
  );
}

export async function createStripeRefund(input: {
  amountCents?: number;
  idempotencyKey: string;
  metadata?: Record<string, string>;
  orderId: string;
  paymentIntentId: string;
}): Promise<StripeRefund> {
  const form = toStripeForm({
    amount: input.amountCents,
    "metadata[orderId]": input.orderId,
    payment_intent: input.paymentIntentId,
    reason: "requested_by_customer",
  });
  for (const [key, value] of Object.entries(input.metadata ?? {})) {
    form.set(`metadata[${key}]`, value);
  }
  return stripeRequest<StripeRefund>("/refunds", {
    body: form,
    idempotencyKey: input.idempotencyKey,
  });
}

export async function retrieveStripeRefund(
  refundId: string
): Promise<StripeRefund> {
  return stripeRequest<StripeRefund>(
    `/refunds/${encodeURIComponent(refundId)}`
  );
}

export async function listStripeRefunds(
  paymentIntentId: string
): Promise<{ data: StripeRefund[] }> {
  const refunds: StripeRefund[] = [];
  let startingAfter: string | null = null;
  // Stripe caps list pages at 100; follow has_more so a PaymentIntent with
  // many refunds is never mistaken for having no refund for a pending claim.
  for (let page = 0; page < 20; page += 1) {
    const base = `/refunds?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`;
    const path: string = startingAfter
      ? `${base}&starting_after=${encodeURIComponent(startingAfter)}`
      : base;
    const response: {
      data: StripeRefund[];
      has_more?: boolean;
    } = await stripeRequest<{
      data: StripeRefund[];
      has_more?: boolean;
    }>(path);
    refunds.push(...response.data);
    const last: StripeRefund | undefined = response.data.at(-1);
    if (!response.has_more || !last) {
      break;
    }
    startingAfter = last.id;
  }
  return { data: refunds };
}

export async function expireStripeCheckoutSession(
  sessionId: string
): Promise<StripeCheckoutSession> {
  return stripeRequest<StripeCheckoutSession>(
    `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
    { body: new URLSearchParams() }
  );
}

export async function signStripeWebhookPayload(input: {
  payload: string;
  secret: string;
  timestamp?: number;
}): Promise<string> {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  const signature = await hmacSha256Hex(
    input.secret,
    `${timestamp}.${input.payload}`
  );
  return `t=${timestamp},v1=${signature}`;
}

// ── Subscriptions (monthly credit memberships) ────────────────────────────

export interface StripeProduct {
  default_price?: string | null;
  id: string;
}

export interface StripePrice {
  id: string;
  product: string;
  recurring?: { interval: string } | null;
  unit_amount: number | null;
}

export interface StripeBillingPortalSession {
  id: string;
  url: string;
}

export async function upsertStripeMembershipProduct(input: {
  name: string;
  planId: string;
  productId: string | null;
}): Promise<StripeProduct> {
  const form = toStripeForm({
    "metadata[kind]": "membership",
    "metadata[planId]": input.planId,
    name: `ReLuxury Studio Membership: ${input.name}`,
  });
  if (input.productId) {
    return stripeRequest<StripeProduct>(
      `/products/${encodeURIComponent(input.productId)}`,
      { body: form }
    );
  }
  return stripeRequest<StripeProduct>("/products", {
    body: form,
    idempotencyKey: `membership-product:${input.planId}`,
  });
}

/**
 * Stripe Prices are immutable, so a changed monthly amount creates a new
 * recurring Price and makes it the product default. The idempotency key ties
 * the request to the plan + amount so a retry never makes a duplicate Price.
 */
export async function createStripeMonthlyPrice(input: {
  amountCents: number;
  planId: string;
  previousPriceId: string | null;
  productId: string;
}): Promise<StripePrice> {
  const form = toStripeForm({
    currency: "usd",
    "metadata[kind]": "membership",
    "metadata[planId]": input.planId,
    product: input.productId,
    "recurring[interval]": "month",
    "recurring[interval_count]": 1,
    unit_amount: input.amountCents,
  });
  const price = await stripeRequest<StripePrice>("/prices", {
    body: form,
    // Including the replaced price keeps a later switch back to an old amount
    // from replaying a stale, deactivated Price.
    idempotencyKey: `membership-price:${input.planId}:${input.amountCents}:${input.previousPriceId ?? "none"}`,
  });
  await stripeRequest<StripeProduct>(
    `/products/${encodeURIComponent(input.productId)}`,
    { body: toStripeForm({ default_price: price.id }) }
  );
  return price;
}

export async function retrieveStripePrice(
  priceId: string
): Promise<StripePrice> {
  return stripeRequest<StripePrice>(`/prices/${encodeURIComponent(priceId)}`);
}

export async function deactivateStripePrice(priceId: string): Promise<void> {
  await stripeRequest<StripePrice>(`/prices/${encodeURIComponent(priceId)}`, {
    body: toStripeForm({ active: false }),
  });
}

export async function archiveStripeProduct(productId: string): Promise<void> {
  await stripeRequest<StripeProduct>(
    `/products/${encodeURIComponent(productId)}`,
    { body: toStripeForm({ active: false }) }
  );
}

export async function createStripeSubscriptionCheckoutSession(input: {
  appUrl: string;
  customerId: string;
  idempotencyKey: string;
  planId: string;
  priceId: string;
  userId: string;
}): Promise<StripeCheckoutSession> {
  const baseUrl = input.appUrl.replace(/\/+$/, "");
  const form = toStripeForm({
    cancel_url: `${baseUrl}/events?membership=canceled#memberships`,
    client_reference_id: `membership:${input.userId}`,
    customer: input.customerId,
    "line_items[0][price]": input.priceId,
    "line_items[0][quantity]": 1,
    "metadata[kind]": "membership",
    "metadata[planId]": input.planId,
    "metadata[userId]": input.userId,
    mode: "subscription",
    "subscription_data[metadata][kind]": "membership",
    "subscription_data[metadata][planId]": input.planId,
    "subscription_data[metadata][userId]": input.userId,
    success_url: `${baseUrl}/events?membership=success#memberships`,
  });
  return stripeRequest<StripeCheckoutSession>("/checkout/sessions", {
    body: form,
    idempotencyKey: input.idempotencyKey,
  });
}

export async function createStripeBillingPortalSession(input: {
  customerId: string;
  returnUrl: string;
}): Promise<StripeBillingPortalSession> {
  return stripeRequest<StripeBillingPortalSession>("/billing_portal/sessions", {
    body: toStripeForm({
      customer: input.customerId,
      return_url: input.returnUrl,
    }),
  });
}
