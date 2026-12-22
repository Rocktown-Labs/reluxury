import { createDb, readBusinessContact } from "@reluxury/db";
import {
  auditLog,
  emailOtpCodes,
  emailOtpRateLimits,
  staffMembers,
  user as userTable,
} from "@reluxury/db/schema";
import { env } from "@reluxury/env/server";
import { EMAIL_FROM, otpCodeHtml, welcomeHtml } from "@reluxury/transactional";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { and, eq, gt, gte, isNull, lt, sql } from "drizzle-orm";
import * as z from "zod";

import {
  getConfiguredAdminEmails,
  isMailDeliveryConfigured,
  isProductionRuntime,
  sendAppEmail,
} from "./mail";
import {
  OTP_LENGTH,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_SECONDS,
} from "./otp-shared";
import { getPermissionsForRole } from "./permissions";
import { provisionStripeCustomerSafely } from "./stripe";

const OTP_REQUEST_WINDOW_SECONDS = 15 * 60;
const OTP_MAX_REQUESTS_PER_EMAIL = 5;
const OTP_MAX_REQUESTS_PER_IP = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_VERIFY_WINDOW_SECONDS = 15 * 60;
const OTP_MAX_VERIFY_PER_EMAIL = 10;
const OTP_MAX_VERIFY_PER_IP = 20;

const INVALID_OTP_MESSAGE =
  "That code is invalid or has expired. Request a new code.";
const ADMIN_ROUTE = "/admin";
const DASHBOARD_ROUTE = "/dashboard";
const TURNSTILE_SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type AuthDb = NonNullable<ReturnType<typeof createDb>>;

function invalidOtpError() {
  return APIError.from("BAD_REQUEST", {
    code: "INVALID_OTP",
    message: INVALID_OTP_MESSAGE,
  });
}

let warnedMissingClientIp = false;

function getClientIp(headers?: Headers): string {
  if (!headers) {
    return "unknown";
  }
  const cfConnectingIp = headers.get("cf-connecting-ip")?.trim();
  if (cfConnectingIp) {
    return cfConnectingIp;
  }
  // Ignore caller-controlled forwarding headers in production: Cloudflare
  // always sets cf-connecting-ip there, and rotating forwarding headers must
  // not evade the per-IP OTP limits. Local dev/e2e keeps the fallbacks.
  if (isProductionRuntime()) {
    if (!warnedMissingClientIp) {
      warnedMissingClientIp = true;
      console.warn(
        "OTP rate limiting: missing cf-connecting-ip in production; using shared unknown bucket"
      );
    }
    return "unknown";
  }
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) {
      return first;
    }
  }
  return headers.get("x-real-ip")?.trim() || "unknown";
}

function readRuntimeEnvValue(name: string): string {
  try {
    const record = env as unknown as Record<string, string | undefined>;
    return record[name] ?? "";
  } catch {
    return "";
  }
}

function isAllowedTurnstileHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  const configuredDomain = readRuntimeEnvValue("APP_DOMAIN")
    .trim()
    .toLowerCase()
    .replaceAll(/^\.+|\.+$/g, "");
  if (
    configuredDomain &&
    (normalized === configuredDomain ||
      normalized.endsWith(`.${configuredDomain}`))
  ) {
    return true;
  }
  if (
    !isProductionRuntime() &&
    (normalized === "localhost" || normalized === "127.0.0.1")
  ) {
    return true;
  }
  const runtime = env as unknown as {
    BETTER_AUTH_URL?: string;
    CORS_ORIGIN?: string;
  };
  for (const candidate of [runtime.BETTER_AUTH_URL, runtime.CORS_ORIGIN]) {
    if (!candidate) {
      continue;
    }
    try {
      if (new URL(candidate).hostname.toLowerCase() === normalized) {
        return true;
      }
    } catch {
      // Ignore malformed configured origins.
    }
  }
  return false;
}

async function verifyCaptchaToken(
  token: string | undefined,
  ip: string
): Promise<void> {
  const secret = readRuntimeEnvValue("TURNSTILE_SECRET_KEY");
  const captchaError = APIError.from("BAD_REQUEST", {
    code: "CAPTCHA_FAILED",
    message: "Verification failed. Please try again.",
  });
  if (!secret) {
    // Local dev, tests, and preview environments fail open until a secret is
    // configured. Production (APP_ENV=production) fails closed so a missing
    // binding cannot silently disable bot protection.
    if (isProductionRuntime()) {
      console.error("Turnstile secret is not configured in production");
      throw captchaError;
    }
    return;
  }
  if (!token) {
    throw captchaError;
  }
  const siteverifyBody = new URLSearchParams({
    response: token,
    secret,
  });
  if (ip !== "unknown") {
    siteverifyBody.set("remoteip", ip);
  }
  let result: {
    action?: string;
    hostname?: string;
    success?: boolean;
  };
  try {
    const response = await fetch(TURNSTILE_SITEVERIFY_URL, {
      body: siteverifyBody,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    if (!response.ok) {
      throw new Error(`siteverify ${response.status}`);
    }
    result = (await response.json()) as typeof result;
  } catch {
    // Never log the captcha token or secret.
    console.error("Turnstile siteverify failed");
    throw captchaError;
  }
  if (
    result.success !== true ||
    result.action !== "login" ||
    typeof result.hostname !== "string" ||
    !isAllowedTurnstileHostname(result.hostname)
  ) {
    throw captchaError;
  }
}

function generateOtp(): string {
  // Rejection sampling keeps all OTP_LENGTH-digit codes uniform.
  const modulus = 10 ** OTP_LENGTH;
  const limit = Math.floor(0xff_ff_ff_ff / modulus) * modulus;
  let value = limit;
  while (value >= limit) {
    value = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
  }
  return String(value % modulus).padStart(OTP_LENGTH, "0");
}

const OTP_STATE_RETENTION_MS = 24 * 60 * 60 * 1000;

async function pruneStaleOtpState(db: AuthDb, now: Date): Promise<void> {
  const staleBefore = new Date(now.getTime() - OTP_STATE_RETENTION_MS);
  await db
    .delete(emailOtpCodes)
    .where(lt(emailOtpCodes.expiresAt, staleBefore));
  await db
    .delete(emailOtpRateLimits)
    .where(lt(emailOtpRateLimits.windowStartedAt, staleBefore));
}

async function hashOtp(
  secret: string,
  email: string,
  code: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${email}:${code}`)
  );
  return [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function deriveNameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? "";
  const cleaned = local
    .replaceAll(/[._-]+/g, " ")
    .trim()
    .slice(0, 80);
  if (!cleaned) {
    return "Customer";
  }
  return cleaned.replaceAll(/\b\w/g, (letter) => letter.toUpperCase());
}

interface WindowCounter {
  count: number;
  windowStartedAt: Date;
}

async function bumpWindow(
  db: AuthDb,
  key: string,
  windowSeconds: number,
  now: Date
): Promise<WindowCounter> {
  const nowMs = now.getTime();
  const cutoffMs = nowMs - windowSeconds * 1000;
  const rows = await db
    .insert(emailOtpRateLimits)
    .values({ count: 1, key, windowStartedAt: now })
    .onConflictDoUpdate({
      set: {
        count: sql`case when ${emailOtpRateLimits.windowStartedAt} <= ${cutoffMs} then 1 else ${emailOtpRateLimits.count} + 1 end`,
        windowStartedAt: sql`case when ${emailOtpRateLimits.windowStartedAt} <= ${cutoffMs} then ${nowMs} else ${emailOtpRateLimits.windowStartedAt} end`,
      },
      target: emailOtpRateLimits.key,
    })
    .returning({
      count: emailOtpRateLimits.count,
      windowStartedAt: emailOtpRateLimits.windowStartedAt,
    });
  const [row] = rows;
  return row ?? { count: 1, windowStartedAt: now };
}

function decrementRateLimit(db: AuthDb, key: string) {
  return db
    .update(emailOtpRateLimits)
    .set({
      count: sql`case when ${emailOtpRateLimits.count} > 0 then ${emailOtpRateLimits.count} - 1 else 0 end`,
    })
    .where(eq(emailOtpRateLimits.key, key));
}

async function consumeRateLimit(
  db: AuthDb,
  key: string,
  limit: number,
  windowSeconds: number,
  now: Date
): Promise<{ allowed: boolean }> {
  const row = await bumpWindow(db, key, windowSeconds, now);
  return { allowed: row.count <= limit };
}

async function reserveCooldown(
  db: AuthDb,
  email: string,
  now: Date
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const row = await bumpWindow(
    db,
    `cooldown:${email}`,
    OTP_RESEND_COOLDOWN_SECONDS,
    now
  );
  if (row.count === 1) {
    return { allowed: true, retryAfterSeconds: 0 };
  }
  const startedMs = row.windowStartedAt.getTime();
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil(
      (startedMs + OTP_RESEND_COOLDOWN_SECONDS * 1000 - now.getTime()) / 1000
    )
  );
  return { allowed: false, retryAfterSeconds };
}

export interface OtpUserLike {
  banned?: boolean | null;
  email: string;
  emailVerified?: boolean | null;
  id: string;
  name?: string | null;
  role?: string | null;
}

/**
 * Auto-provisions owner access only for an inbox listed in ADMIN_EMAILS and
 * only when that user has no existing staff membership row. Existing staff
 * memberships are never altered here, so deactivation/removal/revocation
 * decisions made by an owner stay intact across passwordless sign-ins.
 */
export async function ensureConfiguredOwnerAccess(
  db: AuthDb,
  user: Pick<OtpUserLike, "banned" | "email" | "id">
): Promise<{ activated: boolean }> {
  if (user.banned === true) {
    return { activated: false };
  }
  const configured = getConfiguredAdminEmails();
  if (!configured.includes(user.email.toLowerCase())) {
    return { activated: false };
  }
  const existingStaff = await db
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(eq(staffMembers.userId, user.id))
    .limit(1);
  if (existingStaff.length > 0) {
    return { activated: false };
  }
  const permissions = JSON.stringify(getPermissionsForRole("owner"));
  await db.batch([
    db.insert(staffMembers).values({
      id: crypto.randomUUID(),
      invitedBy: null,
      isActive: true,
      permissions,
      role: "owner",
      title: null,
      userId: user.id,
    }),
    db
      .update(userTable)
      .set({ emailVerified: true, role: "admin" })
      .where(eq(userTable.id, user.id)),
  ]);
  try {
    await db.insert(auditLog).values({
      action: "owner.auto_activated",
      actorUserId: user.id,
      details: JSON.stringify({ email: user.email.toLowerCase() }),
      entityId: user.id,
      entityType: "user",
      id: crypto.randomUUID(),
    });
  } catch {
    // Audit failure must not block a verified sign-in.
  }
  return { activated: true };
}

async function sendWelcomeEmailOnce(email: string, name: string) {
  try {
    const business = await readBusinessContact(createDb() as AuthDb);
    await sendAppEmail({
      from: EMAIL_FROM.noreply,
      html: welcomeHtml({ business, name }),
      kind: "auth.welcome",
      subject: "Welcome to ReLUXURY",
      to: email,
    });
  } catch {
    // Welcome email is best-effort and never blocks sign-in.
  }
}

async function getActiveStaffRole(
  db: AuthDb,
  userId: string
): Promise<string | null> {
  const [row] = await db
    .select({ role: staffMembers.role })
    .from(staffMembers)
    .where(
      and(eq(staffMembers.userId, userId), eq(staffMembers.isActive, true))
    )
    .limit(1);
  return row?.role ?? null;
}

export const requestOtp = createAuthEndpoint(
  "/passwordless/request-otp",
  {
    body: z.object({
      email: z.string().min(3).max(254),
      turnstileToken: z.string().max(2048).optional(),
    }),
    method: "POST",
  },
  async (ctx) => {
    const email = ctx.body.email.trim().toLowerCase();
    if (!z.email().safeParse(email).success) {
      throw APIError.from("BAD_REQUEST", {
        code: "INVALID_EMAIL",
        message: "Enter a valid email address.",
      });
    }
    const now = new Date();
    const db = createDb() as AuthDb;
    const ip = getClientIp(ctx.headers);

    await verifyCaptchaToken(ctx.body.turnstileToken, ip);

    if (!isMailDeliveryConfigured()) {
      // Fail before consuming rate budget or checking account existence so a
      // misconfigured mail binding cannot silently strand every user.
      throw APIError.from("SERVICE_UNAVAILABLE", {
        code: "OTP_DELIVERY_UNAVAILABLE",
        message:
          "Email delivery is temporarily unavailable. Please try again later.",
      });
    }

    // Check the short resend cooldown before touching the daily request
    // budgets so retrying during the cooldown does not burn the window.
    const cooldown = await reserveCooldown(db, email, now);
    if (!cooldown.allowed) {
      throw APIError.from("TOO_MANY_REQUESTS", {
        code: "OTP_COOLDOWN",
        message: `Please wait ${cooldown.retryAfterSeconds} seconds before requesting another code.`,
      });
    }
    const emailKey = `request:email:${email}`;
    const ipKey = `request:ip:${ip}`;
    const emailLimit = await consumeRateLimit(
      db,
      emailKey,
      OTP_MAX_REQUESTS_PER_EMAIL,
      OTP_REQUEST_WINDOW_SECONDS,
      now
    );
    const ipLimit = await consumeRateLimit(
      db,
      ipKey,
      OTP_MAX_REQUESTS_PER_IP,
      OTP_REQUEST_WINDOW_SECONDS,
      now
    );
    if (!emailLimit.allowed || !ipLimit.allowed) {
      await db.batch([
        // The request was rejected before any code was produced, so also
        // release the cooldown reserved above and report the rate limit.
        db
          .delete(emailOtpRateLimits)
          .where(eq(emailOtpRateLimits.key, `cooldown:${email}`)),
        decrementRateLimit(db, emailKey),
        decrementRateLimit(db, ipKey),
      ]);
      throw APIError.from("TOO_MANY_REQUESTS", {
        code: "OTP_RATE_LIMITED",
        message: "Too many code requests. Please try again later.",
      });
    }
    await pruneStaleOtpState(db, now);

    const existing = await ctx.context.internalAdapter.findUserByEmail(email);
    const blocked =
      (existing?.user as OtpUserLike | undefined)?.banned === true;
    if (!blocked) {
      const code = generateOtp();
      const codeHash = await hashOtp(ctx.context.secret, email, code);
      const codeId = crypto.randomUUID();
      const expiresAt = new Date(now.getTime() + OTP_TTL_SECONDS * 1000);
      // Resending atomically invalidates any previous unconsumed code and
      // inserts the new one, so only one code can be active per inbox.
      await db.batch([
        db
          .delete(emailOtpCodes)
          .where(
            and(
              eq(emailOtpCodes.email, email),
              isNull(emailOtpCodes.consumedAt)
            )
          ),
        db.insert(emailOtpCodes).values({
          attempts: 0,
          codeHash,
          consumedAt: null,
          createdAt: now,
          email,
          expiresAt,
          id: codeId,
          requestIp: ip,
        }),
      ]);
      const result = await sendAppEmail({
        from: EMAIL_FROM.noreply,
        html: otpCodeHtml({
          code,
          expiresInMinutes: Math.round(OTP_TTL_SECONDS / 60),
        }),
        kind: "auth.login_otp",
        subject: "Your ReLUXURY sign-in code",
        to: email,
      });
      if (!result.ok) {
        // Never log the code or the message HTML. Discard the undelivered
        // code and release the cooldown so the user can retry immediately.
        console.error("OTP email delivery failed");
        await db.batch([
          db.delete(emailOtpCodes).where(eq(emailOtpCodes.id, codeId)),
          db
            .delete(emailOtpRateLimits)
            .where(eq(emailOtpRateLimits.key, `cooldown:${email}`)),
          decrementRateLimit(db, emailKey),
          decrementRateLimit(db, ipKey),
        ]);
        throw APIError.from("SERVICE_UNAVAILABLE", {
          code: "OTP_DELIVERY_UNAVAILABLE",
          message:
            "We couldn't send your code right now. Please try again in a moment.",
        });
      }
    }

    // Generic response: identical whether the inbox is new, existing, or banned.
    return ctx.json({
      cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      expiresInSeconds: OTP_TTL_SECONDS,
      ok: true,
    });
  }
);

async function assertVerifyAllowed(
  db: AuthDb,
  email: string,
  ip: string,
  now: Date
): Promise<void> {
  const ipLimit = await consumeRateLimit(
    db,
    `verify:ip:${ip}`,
    OTP_MAX_VERIFY_PER_IP,
    OTP_VERIFY_WINDOW_SECONDS,
    now
  );
  const emailLimit = await consumeRateLimit(
    db,
    `verify:email:${email}`,
    OTP_MAX_VERIFY_PER_EMAIL,
    OTP_VERIFY_WINDOW_SECONDS,
    now
  );
  if (!ipLimit.allowed || !emailLimit.allowed) {
    throw APIError.from("TOO_MANY_REQUESTS", {
      code: "OTP_RATE_LIMITED",
      message:
        "Too many verification attempts. Please request a new code later.",
    });
  }
}

export const verifyOtp = createAuthEndpoint(
  "/passwordless/verify-otp",
  {
    body: z.object({
      code: z.string().min(1).max(12),
      email: z.string().min(3).max(254),
    }),
    method: "POST",
  },
  async (ctx) => {
    const email = ctx.body.email.trim().toLowerCase();
    const code = ctx.body.code.trim();
    if (
      !z.email().safeParse(email).success ||
      !new RegExp(`^\\d{${OTP_LENGTH}}$`).test(code)
    ) {
      throw invalidOtpError();
    }
    const now = new Date();
    const db = createDb() as AuthDb;
    const ip = getClientIp(ctx.headers);

    await assertVerifyAllowed(db, email, ip, now);
    await pruneStaleOtpState(db, now);

    const existing = await ctx.context.internalAdapter.findUserByEmail(email);
    if ((existing?.user as OtpUserLike | undefined)?.banned === true) {
      await db
        .delete(emailOtpCodes)
        .where(
          and(eq(emailOtpCodes.email, email), isNull(emailOtpCodes.consumedAt))
        );
      throw invalidOtpError();
    }

    const codeHash = await hashOtp(ctx.context.secret, email, code);
    // Atomic single-use consume: only one concurrent request can match the
    // unconsumed, unexpired, under-attempt-limit row and set consumed_at.
    const consumed = await db
      .update(emailOtpCodes)
      .set({
        attempts: sql`${emailOtpCodes.attempts} + 1`,
        consumedAt: now,
      })
      .where(
        and(
          eq(emailOtpCodes.email, email),
          eq(emailOtpCodes.codeHash, codeHash),
          isNull(emailOtpCodes.consumedAt),
          gt(emailOtpCodes.expiresAt, now),
          lt(emailOtpCodes.attempts, OTP_MAX_ATTEMPTS)
        )
      )
      .returning({ id: emailOtpCodes.id });

    const [consumedRow] = consumed;
    if (!consumedRow) {
      // Wrong, expired, already-used, or missing code. Count the attempt and
      // invalidate the active code once the attempt cap is reached.
      await db
        .update(emailOtpCodes)
        .set({ attempts: sql`${emailOtpCodes.attempts} + 1` })
        .where(
          and(eq(emailOtpCodes.email, email), isNull(emailOtpCodes.consumedAt))
        );
      await db
        .delete(emailOtpCodes)
        .where(
          and(
            eq(emailOtpCodes.email, email),
            isNull(emailOtpCodes.consumedAt),
            gte(emailOtpCodes.attempts, OTP_MAX_ATTEMPTS)
          )
        );
      throw invalidOtpError();
    }

    await db.delete(emailOtpCodes).where(eq(emailOtpCodes.id, consumedRow.id));

    let user = existing?.user as unknown as OtpUserLike | undefined;
    let isNewUser = false;
    if (!user) {
      const created = await ctx.context.internalAdapter.createUser({
        email,
        emailVerified: true,
        name: deriveNameFromEmail(email),
      });
      user = created as OtpUserLike;
      isNewUser = true;
    } else if (user.emailVerified !== true) {
      await ctx.context.internalAdapter.updateUser(user.id, {
        emailVerified: true,
      });
      user = { ...user, emailVerified: true };
    }

    let ownerResult: { activated: boolean } = { activated: false };
    try {
      ownerResult = await ensureConfiguredOwnerAccess(db, user);
    } catch {
      // Owner provisioning must never block an otherwise verified sign-in.
      console.error("Owner auto-provisioning failed during OTP verify");
    }
    const userRole = ownerResult.activated
      ? "admin"
      : (user.role ?? "customer");

    await provisionStripeCustomerSafely(db, {
      email: user.email,
      id: user.id,
      name: user.name ?? null,
    });

    const staffRole = await getActiveStaffRole(db, user.id);
    const session = await ctx.context.internalAdapter.createSession(
      user.id,
      false
    );
    if (!session) {
      throw APIError.from("INTERNAL_SERVER_ERROR", {
        code: "SESSION_FAILED",
        message: "Could not start a session. Please try again.",
      });
    }
    await setSessionCookie(ctx, {
      session,
      user: {
        ...user,
        emailVerified: true,
        role: userRole,
      } as unknown as Parameters<typeof setSessionCookie>[1]["user"],
    });

    if (isNewUser) {
      await sendWelcomeEmailOnce(
        user.email,
        user.name ?? deriveNameFromEmail(email)
      );
    }

    return ctx.json({
      ok: true,
      redirectTo: staffRole ? ADMIN_ROUTE : DASHBOARD_ROUTE,
      user: {
        email: user.email,
        id: user.id,
        name: user.name ?? deriveNameFromEmail(email),
        role: userRole,
        staffRole,
      },
    });
  }
);

export function passwordlessOtp(): BetterAuthPlugin {
  return {
    endpoints: {
      requestOtp,
      verifyOtp,
    },
    id: "passwordless-otp",
    onRequest: async (request, ctx) => {
      // `disabledPaths` matches exact strings only, so block the dynamic
      // legacy reset-password token callback here as well.
      const basePath = new URL(ctx.baseURL).pathname;
      const { pathname } = new URL(request.url);
      const relative =
        basePath === "/" ? pathname : pathname.slice(basePath.length);
      if (relative.startsWith("/reset-password/")) {
        return { response: new Response("Not Found", { status: 404 }) };
      }
    },
  };
}
