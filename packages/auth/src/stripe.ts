import { stripe as stripePluginFactory } from "@better-auth/stripe";
import { user as userTable } from "@reluxury/db/schema";
import { env } from "@reluxury/env/server";
import type { BetterAuthPlugin } from "better-auth";
import { and, eq, isNull } from "drizzle-orm";

import type { AuthDb } from "./otp";

const STRIPE_API_BASE = "https://api.stripe.com/v1";
const STRIPE_REQUEST_TIMEOUT_MS = 5000;
const STRIPE_CUSTOMER_SYNC_TIMEOUT_MS = 4000;
const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;
const STRIPE_CUSTOMER_ID_PATTERN = /^cus_[A-Za-z0-9_]+$/;
const STRIPE_CUSTOMER_IDEMPOTENCY_PREFIX = "reluxury-stripe-customer-";

function runtimeEnv(): Record<string, string | undefined> {
  return env as unknown as Record<string, string | undefined>;
}

function getStripeSecretKey(): string {
  return runtimeEnv().STRIPE_SECRET_KEY ?? "";
}

function isStripeLiveKey(key: string): boolean {
  return key.startsWith("sk_live_") || key.startsWith("rk_live_");
}

function isStripeTestKey(key: string): boolean {
  return key.startsWith("sk_test_") || key.startsWith("rk_test_");
}

/**
 * Stripe customer sync follows the same stage isolation as checkout:
 * production requires a live key and every other stage requires a test key,
 * so a preview/local worker can never write to live Stripe.
 */
export function isStripeCustomerSyncConfigured(): boolean {
  const key = getStripeSecretKey();
  if (!key) {
    return false;
  }
  return runtimeEnv().STRIPE_MODE === "live"
    ? isStripeLiveKey(key)
    : isStripeTestKey(key);
}

/**
 * The Better Auth Stripe plugin's webhook endpoint is only registered when a
 * Stripe signing secret is present; otherwise there is nothing it could verify.
 */
export function isStripeWebhookConfigured(): boolean {
  return (runtimeEnv().STRIPE_WEBHOOK_SECRET ?? "").startsWith("whsec_");
}

export class StripeCustomerSyncError extends Error {
  readonly code: string | null;
  readonly status: number;
  readonly type: string | null;

  constructor(
    status: number,
    options: { code?: string | null; type?: string | null } = {}
  ) {
    super(`Stripe request failed (${status})`);
    this.name = "StripeCustomerSyncError";
    this.status = status;
    this.code = options.code ?? null;
    this.type = options.type ?? null;
  }
}

function logStripeCustomerSyncFailure(error: unknown): void {
  if (error instanceof StripeCustomerSyncError) {
    const detail = [error.status, error.code, error.type]
      .filter(Boolean)
      .join("/");
    console.error(`Stripe customer provisioning failed (${detail})`);
    return;
  }
  console.error(
    "Stripe customer provisioning failed",
    error instanceof Error ? error.name : "unknown error"
  );
}

function assertStripeCustomerSyncKey(): string {
  const key = getStripeSecretKey();
  if (!isStripeCustomerSyncConfigured()) {
    throw new Error("Stripe is not configured for this environment");
  }
  return key;
}

export function normalizeStripeCustomerId(
  value: string | null | undefined
): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return STRIPE_CUSTOMER_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function escapeStripeSearchValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function stripeCustomerIdempotencyKey(userId: string): string {
  return `${STRIPE_CUSTOMER_IDEMPOTENCY_PREFIX}${userId}`;
}

export interface StripeCustomerRecord {
  deleted?: boolean;
  email?: string | null;
  id: string;
  metadata?: Record<string, string> | null;
  name?: string | null;
}

interface StripeCustomerCreateParams {
  email?: string;
  metadata?: Record<string, string | undefined>;
  name?: string;
}

export interface StripeCustomerClient {
  customers: {
    create: (
      params: StripeCustomerCreateParams,
      options?: { idempotencyKey?: string }
    ) => Promise<StripeCustomerRecord>;
    list: (params: {
      email?: string;
      limit?: number;
    }) => AsyncIterable<StripeCustomerRecord>;
    retrieve: (id: string) => Promise<StripeCustomerRecord>;
    search: (params: {
      limit?: number;
      query: string;
    }) => Promise<{ data: StripeCustomerRecord[] }>;
    update: (
      id: string,
      params: StripeCustomerCreateParams
    ) => Promise<StripeCustomerRecord>;
  };
  webhooks: {
    constructEventAsync: (
      payload: string,
      signature: string,
      secret: string
    ) => Promise<unknown>;
  };
}

function appendCustomerForm(
  form: URLSearchParams,
  params: StripeCustomerCreateParams
): void {
  if (params.email !== undefined) {
    form.set("email", params.email);
  }
  if (params.name !== undefined) {
    form.set("name", params.name);
  }
  for (const [key, value] of Object.entries(params.metadata ?? {})) {
    if (value !== undefined) {
      form.set(`metadata[${key}]`, value);
    }
  }
}

async function stripeApiRequest<T>(
  path: string,
  input: {
    body?: URLSearchParams;
    idempotencyKey?: string;
    method?: "GET" | "POST";
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  const key = assertStripeCustomerSyncKey();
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
    signal: input.signal ?? AbortSignal.timeout(STRIPE_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: { code?: string | null; type?: string | null };
    } | null;
    throw new StripeCustomerSyncError(response.status, {
      code: payload?.error?.code ?? null,
      type: payload?.error?.type ?? null,
    });
  }
  return (await response.json()) as T;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < hex.length; index += 2) {
    bytes[index / 2] = Number.parseInt(hex.slice(index, index + 2), 16);
  }
  return bytes;
}

async function verifyStripeWebhookSignature(input: {
  header: string;
  nowMs?: number;
  payload: string;
  secret: string;
}): Promise<boolean> {
  if (!input.secret || !input.header) {
    return false;
  }
  let timestamp = Number.NaN;
  const signatures: string[] = [];
  for (const part of input.header.split(",")) {
    const [key, value] = part.trim().split("=");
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
  if (Math.abs(nowSeconds - timestamp) > STRIPE_WEBHOOK_TOLERANCE_SECONDS) {
    return false;
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(input.secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["verify"]
  );
  const payloadBytes = encoder.encode(`${timestamp}.${input.payload}`);
  for (const signature of signatures) {
    const signatureBytes = hexToBytes(signature);
    if (
      signatureBytes &&
      // oxlint-disable-next-line no-await-in-loop -- Stripe may send several v1 signatures
      (await crypto.subtle.verify("HMAC", key, signatureBytes, payloadBytes))
    ) {
      return true;
    }
  }
  return false;
}

function emptyCustomerIterable(): AsyncIterable<StripeCustomerRecord> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next() {
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
}

/**
 * Minimal fetch-based Stripe client for the Better Auth Stripe plugin.
 *
 * Better Auth's plugin links a freshly created user to any existing Stripe
 * customer whose email matches. ReLink does not accept email-only matching,
 * so `customers.search` here only answers queries keyed by our own `userId`
 * metadata, and `customers.list` (the plugin's email fallback) returns no
 * matches. Customer creation is idempotent per user id.
 */
export function createStripePluginClient(
  clientOptions: { signal?: AbortSignal } = {}
): StripeCustomerClient {
  return {
    customers: {
      async create(params, options) {
        const form = new URLSearchParams();
        appendCustomerForm(form, params);
        const userId = params.metadata?.userId;
        const idempotencyKey =
          options?.idempotencyKey ??
          (userId ? stripeCustomerIdempotencyKey(userId) : undefined);
        return stripeApiRequest<StripeCustomerRecord>("/customers", {
          body: form,
          idempotencyKey,
          signal: clientOptions.signal,
        });
      },
      list() {
        // Deliberately never link customers by email. Better Auth iterates
        // this result with `for await`, so return an empty async iterable
        // rather than a Stripe-style list response.
        return emptyCustomerIterable();
      },
      async retrieve(id) {
        return stripeApiRequest<StripeCustomerRecord>(
          `/customers/${encodeURIComponent(id)}`,
          { signal: clientOptions.signal }
        );
      },
      async search(params) {
        if (!params.query.startsWith('metadata["userId"]:')) {
          // Deliberately never link customers by email or other PII.
          return { data: [] };
        }
        const search = new URLSearchParams({
          limit: String(params.limit ?? 1),
          query: params.query,
        });
        return stripeApiRequest<{ data: StripeCustomerRecord[] }>(
          `/customers/search?${search.toString()}`,
          { signal: clientOptions.signal }
        );
      },
      async update(id, params) {
        const form = new URLSearchParams();
        appendCustomerForm(form, params);
        return stripeApiRequest<StripeCustomerRecord>(
          `/customers/${encodeURIComponent(id)}`,
          { body: form, signal: clientOptions.signal }
        );
      },
    },
    webhooks: {
      async constructEventAsync(payload, signature, secret) {
        const valid = await verifyStripeWebhookSignature({
          header: signature,
          payload,
          secret,
        });
        if (!valid) {
          throw new Error("Invalid Stripe webhook signature");
        }
        return JSON.parse(payload) as unknown;
      },
    },
  };
}

export interface StripeLinkableUser {
  email: string;
  id: string;
  name?: string | null;
  stripeCustomerId?: string | null;
}

async function findStripeCustomerByUserId(
  client: StripeCustomerClient,
  userId: string
): Promise<StripeCustomerRecord | null> {
  const query = `metadata["userId"]:"${escapeStripeSearchValue(userId)}" AND metadata["customerType"]:"user"`;
  const result = await client.customers.search({ limit: 1, query });
  const [customer] = result.data;
  if (
    !customer ||
    customer.deleted === true ||
    customer.metadata?.userId !== userId ||
    customer.metadata?.customerType === "organization"
  ) {
    return null;
  }
  return normalizeStripeCustomerId(customer.id) ? customer : null;
}

/**
 * Returns the trusted, server-stored Stripe customer id for a user, creating
 * (or recovering) the Stripe customer at most once when it is missing.
 * Never links by email and never throws into the auth/checkout caller.
 */
export async function ensureStripeCustomerForUser(
  db: AuthDb,
  user: StripeLinkableUser,
  client?: StripeCustomerClient
): Promise<string | null> {
  try {
    const storedFromUser = normalizeStripeCustomerId(user.stripeCustomerId);
    if (storedFromUser) {
      return storedFromUser;
    }
    const [storedRow] = await db
      .select({ stripeCustomerId: userTable.stripeCustomerId })
      .from(userTable)
      .where(eq(userTable.id, user.id))
      .limit(1);
    const stored = normalizeStripeCustomerId(storedRow?.stripeCustomerId);
    if (stored) {
      return stored;
    }
    if (!isStripeCustomerSyncConfigured()) {
      return null;
    }
    // One deadline covers both the metadata search and the create so a Stripe
    // outage can delay sign-in or checkout by at most a few seconds.
    const activeClient =
      client ??
      createStripePluginClient({
        signal: AbortSignal.timeout(STRIPE_CUSTOMER_SYNC_TIMEOUT_MS),
      });
    const existing = await findStripeCustomerByUserId(activeClient, user.id);
    const customer =
      existing ??
      (await activeClient.customers.create(
        {
          email: user.email,
          metadata: {
            customerType: "user",
            userId: user.id,
          },
          name: user.name ?? undefined,
        },
        { idempotencyKey: stripeCustomerIdempotencyKey(user.id) }
      ));
    const customerId = normalizeStripeCustomerId(customer.id);
    if (!customerId) {
      return null;
    }
    await db
      .update(userTable)
      .set({ stripeCustomerId: customerId })
      .where(
        and(eq(userTable.id, user.id), isNull(userTable.stripeCustomerId))
      );
    const [finalRow] = await db
      .select({ stripeCustomerId: userTable.stripeCustomerId })
      .from(userTable)
      .where(eq(userTable.id, user.id))
      .limit(1);
    return normalizeStripeCustomerId(finalRow?.stripeCustomerId) ?? customerId;
  } catch (error) {
    logStripeCustomerSyncFailure(error);
    return null;
  }
}

/**
 * Best-effort wrapper for auth hooks: a Stripe outage or misconfiguration
 * must never block sign-up or sign-in. Checkout still retries provisioning.
 */
export async function provisionStripeCustomerSafely(
  db: AuthDb,
  user: StripeLinkableUser
): Promise<void> {
  try {
    await ensureStripeCustomerForUser(db, user);
  } catch (error) {
    logStripeCustomerSyncFailure(error);
  }
}

/**
 * Resolves the signed-in user's Stripe customer id from our database only.
 * The browser never supplies a customer id.
 */
export async function resolveStripeCustomerForCheckout(
  db: AuthDb,
  userId: string
): Promise<string | null> {
  try {
    const [found] = await db
      .select({
        email: userTable.email,
        id: userTable.id,
        name: userTable.name,
        stripeCustomerId: userTable.stripeCustomerId,
      })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .limit(1);
    if (!found) {
      return null;
    }
    return await ensureStripeCustomerForUser(db, found);
  } catch (error) {
    logStripeCustomerSyncFailure(error);
    return null;
  }
}

/**
 * Clears a stored customer link only when it still matches the id that Stripe
 * reported as missing, so a concurrent fresh link is never discarded.
 */
export async function clearStripeCustomerForUser(
  db: AuthDb,
  userId: string,
  stripeCustomerId: string
): Promise<void> {
  try {
    await db
      .update(userTable)
      .set({ stripeCustomerId: null })
      .where(
        and(
          eq(userTable.id, userId),
          eq(userTable.stripeCustomerId, stripeCustomerId)
        )
      );
  } catch (error) {
    logStripeCustomerSyncFailure(error);
  }
}

/**
 * Registers Better Auth's Stripe plugin for its signup hooks/types and hidden
 * `/stripe/webhook` endpoint. The plugin's built-in `createCustomerOnSignUp`
 * hook links by email and can race our no-email-linking provisioning, so
 * customers are created through `ensureStripeCustomerForUser` on OTP/OAuth
 * sign-in and checkout instead.
 */
export function betterAuthStripePlugin(options: {
  stripeWebhookSecret: string;
}): BetterAuthPlugin {
  return stripePluginFactory({
    createCustomerOnSignUp: false,
    stripeClient: createStripePluginClient() as unknown as Parameters<
      typeof stripePluginFactory
    >[0]["stripeClient"],
    stripeWebhookSecret: options.stripeWebhookSecret,
  }) as unknown as BetterAuthPlugin;
}
