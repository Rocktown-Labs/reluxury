import { env } from "@reluxury/env/server";

export const STRIPE_API_BASE = "https://api.stripe.com/v1";
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;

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

export interface StripeConnectAccount {
  charges_enabled?: boolean;
  details_submitted?: boolean;
  disabled_reason?: string | null;
  email?: string | null;
  id: string;
  metadata?: Record<string, string> | null;
  payouts_enabled?: boolean;
  requirements?: {
    currently_due?: string[] | null;
    disabled_reason?: string | null;
    past_due?: string[] | null;
  } | null;
}

export interface StripeAccountLink {
  expires_at: number;
  object: string;
  url: string;
}

export interface StripeTransfer {
  amount: number;
  amount_reversed?: number;
  destination?: string | null;
  id: string;
  metadata?: Record<string, string> | null;
  reversed?: boolean;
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

export function isStripeTestKey(key: string): boolean {
  return key.startsWith("sk_test_") || key.startsWith("rk_test_");
}

export function isStripeLiveKey(key: string): boolean {
  return key.startsWith("sk_live_") || key.startsWith("rk_live_");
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
 * Stripe Connect seller onboarding and payouts are intentionally restricted to
 * test mode. Production runs in live mode, so live payouts are always refused
 * here until a separate, explicitly reviewed go-live change is made.
 */
export function isConnectTestMode(): boolean {
  return getStripeMode() === "test" && isStripeTestKey(getStripeSecretKey());
}

export function assertConnectTestMode(): void {
  if (getStripeMode() !== "test") {
    throw new Error(
      "Stripe Connect is test-mode only; live payouts are disabled"
    );
  }
  assertStripeTestKey(getStripeSecretKey());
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
  customerEmail: string;
  expiresAtSeconds?: number;
  idempotencyKey: string;
  lineItems: StripeCheckoutLineItem[];
  metadata: Record<string, string>;
  orderId: string;
  orderNumber: string;
}): Promise<StripeCheckoutSession> {
  const baseUrl = input.appUrl.replace(/\/+$/, "");
  const form = toStripeForm({
    cancel_url: `${baseUrl}/checkout?canceled=1&orderId=${encodeURIComponent(
      input.orderId
    )}`,
    client_reference_id: input.orderId,
    customer_email: input.customerEmail,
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

export async function createStripeConnectAccount(input: {
  email: string;
  idempotencyKey: string;
  name: string;
}): Promise<StripeConnectAccount> {
  assertConnectTestMode();
  const form = toStripeForm({
    "capabilities[transfers][requested]": true,
    email: input.email,
    "metadata[product]": "reluxury_consignment",
    "metadata[sellerName]": input.name,
    type: "express",
  });
  return stripeRequest<StripeConnectAccount>("/accounts", {
    body: form,
    idempotencyKey: input.idempotencyKey,
  });
}

export async function createStripeAccountLink(input: {
  account: string;
  refreshUrl: string;
  returnUrl: string;
}): Promise<StripeAccountLink> {
  assertConnectTestMode();
  const form = toStripeForm({
    account: input.account,
    refresh_url: input.refreshUrl,
    return_url: input.returnUrl,
    type: "account_onboarding",
  });
  return stripeRequest<StripeAccountLink>("/account_links", { body: form });
}

export async function retrieveStripeConnectAccount(
  accountId: string
): Promise<StripeConnectAccount> {
  assertConnectTestMode();
  return stripeRequest<StripeConnectAccount>(
    `/accounts/${encodeURIComponent(accountId)}`
  );
}

export async function createStripeTransfer(input: {
  amountCents: number;
  destination: string;
  idempotencyKey: string;
  metadata?: Record<string, string>;
  transferGroup?: string;
}): Promise<StripeTransfer> {
  assertConnectTestMode();
  const form = toStripeForm({
    amount: input.amountCents,
    currency: "usd",
    destination: input.destination,
    transfer_group: input.transferGroup,
  });
  for (const [key, value] of Object.entries(input.metadata ?? {})) {
    form.set(`metadata[${key}]`, value);
  }
  return stripeRequest<StripeTransfer>("/transfers", {
    body: form,
    idempotencyKey: input.idempotencyKey,
  });
}

function hexFromBytes(bytes: Uint8Array): string {
  let result = "";
  for (const byte of bytes) {
    result += byte.toString(16).padStart(2, "0");
  }
  return result;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    const left = a.codePointAt(index) ?? 0;
    const right = b.codePointAt(index) ?? 0;
    diff += Math.abs(left - right);
  }
  return diff === 0;
}

export async function hmacSha256Hex(
  secret: string,
  payload: string
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret) as BufferSource,
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload) as BufferSource
  );
  return hexFromBytes(new Uint8Array(signature));
}

export async function verifyStripeWebhookSignature(input: {
  header: string | null;
  nowMs?: number;
  payload: string;
  secret: string;
  toleranceSeconds?: number;
}): Promise<boolean> {
  if (!input.secret || !input.header) {
    return false;
  }
  const parts = input.header.split(",").map((part) => part.trim());
  let timestamp = Number.NaN;
  const signatures: string[] = [];
  for (const part of parts) {
    const [key, value] = part.split("=");
    if (key === "t") {
      timestamp = Number(value);
    } else if (key === "v1" && value) {
      signatures.push(value);
    }
  }
  if (!Number.isInteger(timestamp) || signatures.length === 0) {
    return false;
  }
  const nowSeconds = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const tolerance = input.toleranceSeconds ?? STRIPE_WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return false;
  }
  const expected = await hmacSha256Hex(
    input.secret,
    `${timestamp}.${input.payload}`
  );
  return signatures.some((signature) =>
    timingSafeEqualHex(signature, expected)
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
