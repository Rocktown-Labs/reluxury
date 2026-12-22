import { readFileSync, readdirSync } from "node:fs";

import { createAuth } from "@reluxury/auth";
import {
  getConfiguredAdminEmails,
  getMailTransportMode,
  sendAppEmail,
} from "@reluxury/auth/mail";
import { readBusinessContact } from "@reluxury/db";
import * as schema from "@reluxury/db/schema";
import {
  intakeLabelReadyHtml,
  otpCodeHtml,
  staffInvitationHtml,
} from "@reluxury/transactional";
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

import { addToCart, mergeGuestCartIntoUserCart } from "@/functions/cart";
import { getOnboarding, saveOnboardingStep } from "@/functions/onboarding";
import type { Onboarding } from "@/functions/onboarding";
import {
  acceptStaffInvite,
  adminGetMyStaffContext,
  adminInviteStaff,
  adminRemoveStaff,
  adminResendInvite,
  adminSetUserBanned,
  adminUpdateStaff,
} from "@/functions/staff";
import type { AppDb } from "@/lib/db";
import { dispatchNotificationOutbox } from "@/lib/notifications";

const hoisted = vi.hoisted(() => ({
  emailSend: vi.fn(),
  env: {
    ADMIN_EMAILS: "owner-inbox@example.invalid",
    APP_DOMAIN: "reluxury.shop",
    APP_ENV: "development",
    BETTER_AUTH_SECRET: "test-secret-for-passwordless-otp-1234567890",
    BETTER_AUTH_URL: "https://pr-18.reluxury.shop",
    CORS_ORIGIN: "https://pr-18.reluxury.shop",
    MAIL_MODE: "capture",
  } as Record<string, unknown>,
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
vi.mock("@tanstack/react-start/server", () => ({ setResponseHeader: vi.fn() }));
vi.mock("@reluxury/env/server", () => ({ env: hoisted.env }));
vi.mock("@/lib/audit", () => ({ auditAction: vi.fn() }));
vi.mock("@/middleware/auth", () => ({ authMiddleware: {} }));
vi.mock("@reluxury/db", () => ({
  createDb: () => database,
  readBusinessContact: vi.fn().mockResolvedValue({
    address: "14217 Corvallis Rd, Ste F",
    businessName: "ReLUXURY",
    email: "",
    hours: "",
    phone: "",
  }),
}));

let mf: Miniflare;
let database: ReturnType<typeof drizzle>;
let legacyAdminRows: {
  banned: number;
  email_verified: number;
  role: string;
}[] = [];
let legacyAdminAccounts: { id: string }[] = [];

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

async function seedUser(input: {
  email: string;
  emailVerified?: boolean;
  id: string;
  name?: string;
  role?: "admin" | "customer";
}) {
  await database.insert(schema.user).values({
    email: input.email,
    emailVerified: input.emailVerified ?? false,
    id: input.id,
    name: input.name ?? input.id,
    role: input.role ?? "customer",
  });
}

async function seedSession(id: string, userId: string, token: string) {
  await database.insert(schema.session).values({
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    id,
    token,
    userId,
  });
}

async function seedStaff(input: {
  id: string;
  isActive?: boolean;
  permissions?: string[];
  role: "admin" | "owner" | "tailor";
  userId: string;
}) {
  await database.insert(schema.staffMembers).values({
    id: input.id,
    isActive: input.isActive ?? true,
    permissions: JSON.stringify(input.permissions ?? []),
    role: input.role,
    userId: input.userId,
  });
}

function sessionContext(
  user: {
    email: string;
    emailVerified?: boolean;
    id: string;
    name?: string;
    role?: "admin" | "customer";
  },
  opts: {
    banned?: boolean;
    sessionId?: string;
    staff?: unknown;
    token?: string;
  } = {}
) {
  return {
    session: {
      session: { id: opts.sessionId ?? "sess-1", token: opts.token ?? "tok-1" },
      staff: opts.staff ?? null,
      user: {
        banned: opts.banned ?? false,
        email: user.email,
        emailVerified: user.emailVerified ?? false,
        id: user.id,
        name: user.name ?? user.id,
        role: user.role ?? "customer",
      },
    },
  };
}

const ownerUser = {
  email: "owner-inbox@example.invalid",
  emailVerified: true,
  id: "owner-1",
  role: "admin" as const,
};
const ownerStaff = {
  id: "staff-owner",
  isActive: true,
  permissions: [],
  role: "owner",
  title: null,
};

async function call<T = unknown>(
  fn: (...args: unknown[]) => T,
  payload: Record<string, unknown>
): Promise<T> {
  return Reflect.apply(fn, null, [payload]) as T;
}

async function captures() {
  return queryAll<{
    dedupe_key: string | null;
    html: string;
    kind: string;
    recipient: string;
    status: string;
    subject: string;
  }>(
    "select dedupe_key, html, kind, recipient, status, subject from mail_captures order by created_at, id"
  );
}

interface AuthResponse {
  body: Record<string, unknown> | null;
  setCookie: string | null;
  status: number;
}

async function authPost(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<AuthResponse> {
  const response = await createAuth().handler(
    new Request(`https://pr-18.reluxury.shop/api/auth${path}`, {
      body: JSON.stringify(body),
      headers: {
        "cf-connecting-ip": "198.51.100.10",
        "content-type": "application/json",
        origin: "https://pr-18.reluxury.shop",
        ...headers,
      },
      method: "POST",
    })
  );
  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = text ? { raw: text } : null;
  }
  return {
    body: parsed,
    setCookie: response.headers.get("set-cookie"),
    status: response.status,
  };
}

async function authGet(path: string): Promise<AuthResponse> {
  const response = await createAuth().handler(
    new Request(`https://pr-18.reluxury.shop/api/auth${path}`, {
      headers: { origin: "https://pr-18.reluxury.shop" },
      method: "GET",
      redirect: "manual",
    })
  );
  const text = await response.text();
  return {
    body: text ? { raw: text } : null,
    setCookie: response.headers.get("set-cookie"),
    status: response.status,
  };
}

function requestOtp(email: string, ip = "198.51.100.10", turnstileToken = "") {
  return authPost(
    "/passwordless/request-otp",
    { email, turnstileToken },
    { "cf-connecting-ip": ip }
  );
}

function verifyOtp(email: string, code: string, ip = "198.51.100.10") {
  return authPost(
    "/passwordless/verify-otp",
    { code, email },
    { "cf-connecting-ip": ip }
  );
}

function extractCode(html: string): string {
  const match = />\s*(\d{6})\s*<\/p>/.exec(html);
  if (!match?.[1]) {
    throw new Error("No six-digit code found in captured email");
  }
  return match[1];
}

async function latestOtpCode(email: string): Promise<string> {
  const rows = await captures();
  const matching = rows.filter(
    (row) => row.kind === "auth.login_otp" && row.recipient === email
  );
  const last = matching.at(-1);
  if (!last) {
    throw new Error(`No OTP capture found for ${email}`);
  }
  return extractCode(last.html);
}

async function clearCooldowns() {
  await run(
    `update email_otp_rate_limits set window_started_at = ${Date.now() - 120_000} where key like 'cooldown:%'`
  );
}

function wrongCode(code: string, offset = 1): string {
  const next = (Number(code) + offset) % 1_000_000;
  return String(next).padStart(6, "0");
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
  const legacyRowsResult = await d1
    .prepare(
      "select banned, email_verified, role from user where lower(email) in ('owner@reluxurydemo.com','reluxuryadmin@demo.com') order by email"
    )
    .all<Record<string, unknown>>();
  legacyAdminRows =
    legacyRowsResult.results as unknown as typeof legacyAdminRows;
  const legacyAccountsResult = await d1
    .prepare(
      "select a.id from account a join user u on u.id = a.user_id where a.provider_id='credential' and lower(u.email) in ('owner@reluxurydemo.com','reluxuryadmin@demo.com')"
    )
    .all<Record<string, unknown>>();
  legacyAdminAccounts =
    legacyAccountsResult.results as unknown as typeof legacyAdminAccounts;
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  hoisted.emailSend.mockReset();
  hoisted.env.APP_DOMAIN = "reluxury.shop";
  hoisted.env.APP_ENV = "development";
  hoisted.env.MAIL_MODE = "capture";
  hoisted.env.ADMIN_EMAILS = "owner-inbox@example.invalid";
  delete hoisted.env.EMAIL;
  for (const table of [
    "cart_merges",
    "cart_items",
    "email_otp_codes",
    "email_otp_rate_limits",
    "audit_log",
    "mail_captures",
    "staff_invitations",
    "staff_members",
    "session",
    "account",
    "notification_outbox",
    "orders",
    "user",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential fixture cleanup
    await run(`delete from ${table}`);
  }
  await seedUser(ownerUser);
  await seedStaff({ id: ownerStaff.id, role: "owner", userId: ownerUser.id });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Cloudflare mail transport with safe preview capture", () => {
  it("captures mail in D1 without network calls when MAIL_MODE is not cloudflare", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    hoisted.env.MAIL_MODE = "capture";
    hoisted.env.EMAIL = { send: hoisted.emailSend };
    expect(getMailTransportMode()).toBe("capture");

    const result = await sendAppEmail({
      dedupeKey: "test:capture:1",
      html: "<p>Hello</p>",
      kind: "test.capture",
      subject: "Captured",
      to: "customer@example.invalid",
    });
    expect(result).toMatchObject({ ok: true, transport: "capture" });
    expect(hoisted.emailSend).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    const rows = await captures();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      dedupe_key: "test:capture:1",
      kind: "test.capture",
      recipient: "customer@example.invalid",
      status: "captured",
    });

    // Duplicate dedupe key is ignored.
    const duplicate = await sendAppEmail({
      dedupeKey: "test:capture:1",
      html: "<p>Hello again</p>",
      kind: "test.capture",
      subject: "Captured",
      to: "customer@example.invalid",
    });
    expect(duplicate.duplicate).toBe(true);
    expect(await captures()).toHaveLength(1);
  });

  it("uses the Cloudflare EMAIL binding only when MAIL_MODE=cloudflare", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    hoisted.env.MAIL_MODE = "cloudflare";
    hoisted.env.EMAIL = { send: hoisted.emailSend };
    expect(getMailTransportMode()).toBe("cloudflare");
    hoisted.emailSend.mockResolvedValue({ messageId: "cf-1" });

    const result = await sendAppEmail({
      html: "<p>Sent</p>",
      kind: "test.cloudflare",
      subject: "Via Cloudflare",
      to: "customer@example.invalid",
    });
    expect(result).toMatchObject({ ok: true, transport: "cloudflare" });
    expect(hoisted.emailSend).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { email: "noreply@mail.reluxury.shop", name: "ReLUXURY" },
        html: "<p>Sent</p>",
        subject: "Via Cloudflare",
        to: "customer@example.invalid",
      })
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await captures()).toHaveLength(0);
  });

  it("falls back to capture when cloudflare mode has no EMAIL binding", () => {
    hoisted.env.MAIL_MODE = "cloudflare";
    expect(getMailTransportMode()).toBe("capture");
  });

  it("fails closed instead of capturing when cloudflare mode lacks an EMAIL binding", async () => {
    hoisted.env.MAIL_MODE = "cloudflare";
    delete hoisted.env.EMAIL;
    const result = await sendAppEmail({
      html: "<p>Should not be captured</p>",
      kind: "test.cloudflare-missing",
      subject: "Unavailable",
      to: "customer@example.invalid",
    });
    expect(result).toMatchObject({ ok: false, transport: "cloudflare" });
    expect(await captures()).toHaveLength(0);
  });
});

describe("transactional email escaping", () => {
  it("escapes interpolated text and rejects unsafe URLs", () => {
    const unsafeUrl = ["javascript", "alert(1)"].join(":");
    const invite = staffInvitationHtml({
      inviteUrl: unsafeUrl,
      inviterName: "<img src=x onerror=1>",
      roleTitle: "<b>Tailor</b>",
    });
    expect(invite).not.toContain("<img");
    expect(invite).not.toContain("<b>Tailor");
    expect(invite).toContain("&lt;img src=x onerror=1&gt;");
    expect(invite).toContain('href="#"');

    const otp = otpCodeHtml({ code: "<b>123456</b>", expiresInMinutes: 10 });
    expect(otp).not.toContain("<b>123456");
    expect(otp).toContain("&lt;b&gt;123456&lt;/b&gt;");

    const label = intakeLabelReadyHtml({
      carrier: "<i>UPS</i>",
      customerName: "A&B",
      labelUrl: 'https://example.invalid/label?a=1&b="2"',
      trackingNumber: "T&T",
    });
    expect(label).toContain("A&amp;B");
    expect(label).not.toContain("<i>UPS</i>");
    expect(label).toContain("https://example.invalid/label?a=1&amp;b=%222%22");
  });
});

describe("configured admin inbox and legacy seeded admins", () => {
  it("parses configured admin emails without any hardcoded fallback", () => {
    hoisted.env.ADMIN_EMAILS =
      " First@Example.invalid , second@example.invalid ";
    expect(getConfiguredAdminEmails()).toEqual([
      "first@example.invalid",
      "second@example.invalid",
    ]);
    hoisted.env.ADMIN_EMAILS = "";
    expect(getConfiguredAdminEmails()).toEqual([]);
  });

  it("disables previously seeded demo admin credentials during migration", () => {
    expect(legacyAdminRows.length).toBeGreaterThan(0);
    for (const row of legacyAdminRows) {
      expect(row.role).toBe("customer");
      expect(row.banned).toBe(1);
      expect(row.email_verified).toBe(0);
    }
    expect(legacyAdminAccounts).toHaveLength(0);
  });
});

describe("staff invitations, permissions and revocation", () => {
  it("sends invite links from the configured base URL and captures them without Resend", async () => {
    await call(adminInviteStaff, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: {
        email: "new-staff@example.invalid",
        name: "New Staff",
        role: "tailor",
      },
    });
    const rows = await captures();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("staff.invite");
    expect(rows[0]?.html).toContain(
      "https://pr-18.reluxury.shop/accept-invite?token="
    );
    expect(rows[0]?.html).not.toContain("https://reluxury.shop/accept-invite");
  });

  it("blocks role escalation for non-owners and admins granting owner", async () => {
    await seedUser({
      email: "admin-2@example.invalid",
      emailVerified: true,
      id: "admin-2",
      role: "admin",
    });
    await seedStaff({ id: "staff-admin-2", role: "admin", userId: "admin-2" });
    const adminCtx = sessionContext(
      {
        email: "admin-2@example.invalid",
        emailVerified: true,
        id: "admin-2",
        role: "admin",
      },
      {
        staff: {
          id: "staff-admin-2",
          isActive: true,
          permissions: [],
          role: "admin",
          title: null,
        },
      }
    );
    await expect(
      call(adminInviteStaff, {
        context: adminCtx,
        data: { email: "other@example.invalid", name: "Other", role: "owner" },
      })
    ).rejects.toThrow("only an owner");

    // Tailor with staff.manage cannot invite admin.
    await seedUser({
      email: "tailor-1@example.invalid",
      emailVerified: true,
      id: "tailor-1",
    });
    await seedStaff({
      id: "staff-tailor-1",
      permissions: ["staff.manage"],
      role: "tailor",
      userId: "tailor-1",
    });
    const tailorCtx = sessionContext(
      {
        email: "tailor-1@example.invalid",
        emailVerified: true,
        id: "tailor-1",
      },
      {
        staff: {
          id: "staff-tailor-1",
          isActive: true,
          permissions: ["staff.manage"],
          role: "tailor",
          title: null,
        },
      }
    );
    await expect(
      call(adminInviteStaff, {
        context: tailorCtx,
        data: { email: "other2@example.invalid", name: "Other", role: "admin" },
      })
    ).rejects.toThrow();
  });

  it("requires a verified matching inbox to accept an invitation and revokes old sessions", async () => {
    await call(adminInviteStaff, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: {
        email: "invitee@example.invalid",
        name: "Invitee",
        role: "tailor",
      },
    });
    const captured = await captures();
    const html = captured[0]?.html ?? "";
    const token = /accept-invite\?token=([A-Za-z0-9-]+)/.exec(html)?.[1];
    expect(token).toBeTruthy();

    // Unverified pre-registered account cannot claim the invite.
    await seedUser({
      email: "invitee@example.invalid",
      emailVerified: false,
      id: "invitee",
    });
    await seedSession("s-old", "invitee", "tok-invitee-old");
    await expect(
      call(acceptStaffInvite, {
        context: sessionContext(
          {
            email: "invitee@example.invalid",
            emailVerified: false,
            id: "invitee",
          },
          { sessionId: "s-old", token: "tok-invitee-old" }
        ),
        data: token,
      })
    ).rejects.toThrow("Verify your email");
    expect(
      await queryAll("select id from staff_members where user_id=?", "invitee")
    ).toHaveLength(0);

    // Verified inbox accepts, existing sessions are revoked except current.
    await database
      .update(schema.user)
      .set({ emailVerified: true })
      .where(eq(schema.user.id, "invitee"));
    await seedSession("s-current", "invitee", "tok-invitee-current");
    const result = await call<{ success: boolean }>(acceptStaffInvite, {
      context: sessionContext(
        {
          email: "invitee@example.invalid",
          emailVerified: true,
          id: "invitee",
        },
        { sessionId: "s-current", token: "tok-invitee-current" }
      ),
      data: token,
    });
    expect(result.success).toBe(true);
    const members = await queryAll<{ is_active: number; role: string }>(
      "select is_active, role from staff_members where user_id=?",
      "invitee"
    );
    expect(members).toEqual([{ is_active: 1, role: "tailor" }]);
    const sessions = await queryAll<{ id: string }>(
      "select id from session where user_id=?",
      "invitee"
    );
    expect(sessions.map((row) => row.id)).toEqual(["s-current"]);
    const invites = await queryAll<{ status: string }>(
      "select status from staff_invitations where email=?",
      "invitee@example.invalid"
    );
    expect(invites).toEqual([{ status: "accepted" }]);
  });

  it("deactivation, removal and bans demote roles and revoke sessions", async () => {
    await seedUser({
      email: "staff-2@example.invalid",
      emailVerified: true,
      id: "staff-2",
      role: "admin",
    });
    await seedStaff({ id: "staff-row-2", role: "admin", userId: "staff-2" });
    await seedSession("s-staff-2", "staff-2", "tok-staff-2");
    await call(adminUpdateStaff, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: { id: "staff-row-2", isActive: false },
    });
    expect(
      await queryAll("select role from user where id=?", "staff-2")
    ).toEqual([{ role: "customer" }]);
    expect(
      await queryAll("select id from session where user_id=?", "staff-2")
    ).toHaveLength(0);

    // Reactivate then remove.
    await call(adminUpdateStaff, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: { id: "staff-row-2", isActive: true, role: "admin" },
    });
    await seedSession("s-staff-2b", "staff-2", "tok-staff-2b");
    await call(adminRemoveStaff, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: "staff-row-2",
    });
    expect(
      await queryAll(
        "select is_active from staff_members where id=?",
        "staff-row-2"
      )
    ).toEqual([{ is_active: 0 }]);
    expect(
      await queryAll("select id from session where user_id=?", "staff-2")
    ).toHaveLength(0);

    // Ban revokes sessions and deactivates staff.
    await seedUser({
      email: "banned@example.invalid",
      emailVerified: true,
      id: "banned-user",
      role: "admin",
    });
    await seedStaff({
      id: "staff-banned",
      role: "admin",
      userId: "banned-user",
    });
    await seedSession("s-banned", "banned-user", "tok-banned");
    await call(adminSetUserBanned, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: { banned: true, email: "banned@example.invalid", reason: "test" },
    });
    expect(
      await queryAll("select banned, role from user where id=?", "banned-user")
    ).toEqual([{ banned: 1, role: "customer" }]);
    expect(
      await queryAll(
        "select is_active from staff_members where id=?",
        "staff-banned"
      )
    ).toEqual([{ is_active: 0 }]);
    expect(
      await queryAll("select id from session where user_id=?", "banned-user")
    ).toHaveLength(0);
  });

  it("reports isFullAdmin only for active staff, never from user.role alone", async () => {
    const context = sessionContext(
      { email: "role-only@example.invalid", id: "role-only", role: "admin" },
      { staff: null }
    );
    const result = await call<{ isFullAdmin: boolean }>(
      adminGetMyStaffContext,
      {
        context,
      }
    );
    expect(result.isFullAdmin).toBe(false);

    const revoked = await call<{ isFullAdmin: boolean }>(
      adminGetMyStaffContext,
      {
        context: sessionContext(ownerUser, {
          staff: { ...ownerStaff, isActive: false },
        }),
      }
    );
    expect(revoked.isFullAdmin).toBe(false);
  });

  it("resends invites through the capture transport without an API key", async () => {
    await call(adminInviteStaff, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: { email: "resend@example.invalid", name: "Resend", role: "tailor" },
    });
    const invite = await queryAll<{ id: string }>(
      "select id from staff_invitations where email=?",
      "resend@example.invalid"
    );
    const result = await call<{ success: boolean }>(adminResendInvite, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: invite[0]?.id,
    });
    expect(result.success).toBe(true);
    const captured = await captures();
    const kinds = captured.map((row) => row.kind);
    expect(kinds).toEqual(["staff.invite", "staff.invite_reminder"]);
  });
});

describe("password authentication is disabled server-side", () => {
  it("rejects legacy password sign-up, sign-in and reset endpoints without sessions or mail", async () => {
    await seedUser({
      email: "legacy@example.invalid",
      emailVerified: true,
      id: "legacy-user",
      name: "Legacy User",
    });

    const attempts: [string, Record<string, unknown>][] = [
      [
        "/sign-up/email",
        {
          email: "new-password@example.invalid",
          name: "Password User",
          password: "Password123!",
        },
      ],
      [
        "/sign-in/email",
        { email: "legacy@example.invalid", password: "Password123!" },
      ],
      [
        "/request-password-reset",
        { email: "legacy@example.invalid", redirectTo: "/login" },
      ],
      [
        "/reset-password",
        { newPassword: "Password123!", token: "legacy-reset-token" },
      ],
      ["/reset-password/legacy-reset-token", { newPassword: "Password123!" }],
      [
        "/change-password",
        { currentPassword: "x", newPassword: "Password123!" },
      ],
      ["/set-password", { newPassword: "Password123!" }],
      ["/send-verification-email", { email: "legacy@example.invalid" }],
      ["/verify-email", { token: "legacy-verification-token" }],
      [
        "/admin/set-user-password",
        { newPassword: "Password123!", userId: "legacy-user" },
      ],
      [
        "/admin/create-user",
        {
          email: "admin-password@example.invalid",
          name: "Password Admin",
          password: "Password123!",
          role: "admin",
        },
      ],
    ];

    for (const [path, body] of attempts) {
      // oxlint-disable-next-line no-await-in-loop -- sequential endpoint assertions
      const result = await authPost(path, body);
      expect(result.status, path).toBe(404);
    }
    const resetCallback = await authGet("/reset-password/legacy-reset-token");
    expect(resetCallback.status).toBe(404);
    expect(
      await queryAll("select id from session where user_id='legacy-user'")
    ).toHaveLength(0);
    expect(
      await queryAll(
        "select id from user where email='new-password@example.invalid'"
      )
    ).toHaveLength(0);
    expect(await captures()).toHaveLength(0);
  });
});

describe("passwordless email OTP signup and sign-in", () => {
  it("creates a new verified customer only after the six-digit code is verified", async () => {
    const email = "Brand.New@Example.invalid";
    const normalized = email.toLowerCase();
    const requested = await requestOtp(email);
    expect(requested.status).toBe(200);
    expect(requested.body).toEqual({
      cooldownSeconds: 60,
      expiresInSeconds: 600,
      ok: true,
    });

    const code = await latestOtpCode(normalized);
    expect(code).toMatch(/^\d{6}$/);
    const rows = await captures();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "auth.login_otp",
      recipient: normalized,
    });
    // The stored row is hashed and never contains the plaintext code.
    const stored = await queryAll<Record<string, unknown>>(
      "select * from email_otp_codes where email=?",
      normalized
    );
    expect(stored).toHaveLength(1);
    expect(String(stored[0]?.code_hash)).not.toContain(code);
    expect(String(stored[0]?.code_hash)).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(code);
    expect(
      await queryAll("select id from user where email=?", normalized)
    ).toHaveLength(0);

    const wrong = await verifyOtp(email, wrongCode(code));
    expect(wrong.status).toBe(400);
    expect(wrong.body?.code).toBe("INVALID_OTP");
    expect(
      await queryAll("select id from user where email=?", normalized)
    ).toHaveLength(0);

    const verified = await verifyOtp("  BRAND.NEW@example.invalid ", code);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      ok: true,
      redirectTo: "/dashboard",
      user: { email: normalized, role: "customer", staffRole: null },
    });
    expect(verified.setCookie).toContain("session_token=");
    const users = await queryAll<{
      email_verified: number;
      id: string;
      name: string;
      role: string;
    }>(
      "select email_verified, id, name, role from user where email=?",
      normalized
    );
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      email_verified: 1,
      name: "Brand New",
      role: "customer",
    });
    expect(
      await queryAll("select id from session where user_id=?", users[0]?.id)
    ).toHaveLength(1);
    const after = await captures();
    expect(after.map((row) => row.kind)).toEqual([
      "auth.login_otp",
      "auth.welcome",
    ]);
    expect(after[1]?.recipient).toBe(normalized);

    // Replaying the consumed code is rejected and creates no second session.
    const replay = await verifyOtp(email, code);
    expect(replay.status).toBe(400);
    expect(replay.body?.code).toBe("INVALID_OTP");
    expect(
      await queryAll("select id from session where user_id=?", users[0]?.id)
    ).toHaveLength(1);
  });

  it("preserves existing accounts, orders and legacy credentials on sign-in", async () => {
    await seedUser({
      email: "existing@example.invalid",
      emailVerified: false,
      id: "existing-1",
      name: "Existing Name",
      role: "customer",
    });
    await database.insert(schema.orders).values({
      email: "existing@example.invalid",
      id: "ord-existing",
      name: "Existing Name",
      orderNumber: "RX-EXISTING",
      paymentStatus: "paid",
      status: "confirmed",
      subtotal: 10,
      total: 10,
      updatedAt: new Date(),
      userId: "existing-1",
    });
    await database.insert(schema.account).values({
      accountId: "existing-1",
      id: "acct-legacy",
      password: "legacy-hash-preserved",
      providerId: "credential",
      userId: "existing-1",
    });

    await requestOtp(" Existing@Example.Invalid ");
    const code = await latestOtpCode("existing@example.invalid");
    const verified = await verifyOtp("existing@example.invalid", code);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      ok: true,
      redirectTo: "/dashboard",
      user: { email: "existing@example.invalid", id: "existing-1" },
    });
    expect(
      await queryAll(
        "select email_verified, id, name, role from user where email='existing@example.invalid'"
      )
    ).toEqual([
      {
        email_verified: 1,
        id: "existing-1",
        name: "Existing Name",
        role: "customer",
      },
    ]);
    expect(
      await queryAll("select id, user_id from orders where id='ord-existing'")
    ).toEqual([{ id: "ord-existing", user_id: "existing-1" }]);
    expect(
      await queryAll(
        "select id from account where id='acct-legacy' and password='legacy-hash-preserved'"
      )
    ).toHaveLength(1);
    // Only the pre-seeded owner and the existing user exist; no welcome mail.
    expect(await queryAll("select id from user")).toHaveLength(2);
    const existingCaptures = await captures();
    expect(existingCaptures.map((row) => row.kind)).toEqual(["auth.login_otp"]);
  });

  it("auto-activates a configured owner and routes them to /admin", async () => {
    hoisted.env.ADMIN_EMAILS = "configured-owner@example.invalid";
    await seedUser({
      email: "configured-owner@example.invalid",
      emailVerified: false,
      id: "configured-owner",
      role: "customer",
    });
    await requestOtp("configured-owner@example.invalid");
    const code = await latestOtpCode("configured-owner@example.invalid");
    const verified = await verifyOtp("configured-owner@example.invalid", code);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      ok: true,
      redirectTo: "/admin",
      user: {
        email: "configured-owner@example.invalid",
        role: "admin",
        staffRole: "owner",
      },
    });
    expect(
      await queryAll(
        "select is_active, role from staff_members where user_id='configured-owner'"
      )
    ).toEqual([{ is_active: 1, role: "owner" }]);
    expect(
      await queryAll(
        "select email_verified, role from user where id='configured-owner'"
      )
    ).toEqual([{ email_verified: 1, role: "admin" }]);
    expect(
      await queryAll(
        "select action from audit_log where action='owner.auto_activated'"
      )
    ).toEqual([{ action: "owner.auto_activated" }]);
    const permissions = await queryAll<{ permissions: string }>(
      "select permissions from staff_members where user_id='configured-owner'"
    );
    expect(JSON.parse(permissions[0]?.permissions ?? "[]")).toContain(
      "staff.manage"
    );
  });

  it("auto-activates a brand-new configured owner inbox on first signup", async () => {
    hoisted.env.ADMIN_EMAILS = "brand-new-owner@example.invalid";
    const email = "brand-new-owner@example.invalid";
    const requested = await requestOtp(email);
    expect(requested.status).toBe(200);
    const code = await latestOtpCode(email);
    const verified = await verifyOtp(email, code);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      ok: true,
      redirectTo: "/admin",
      user: { email, role: "admin", staffRole: "owner" },
    });
    const users = await queryAll<{ id: string }>(
      "select id from user where email=?",
      email
    );
    expect(users).toHaveLength(1);
    expect(
      await queryAll(
        "select is_active, role from staff_members where user_id=?",
        users[0]?.id
      )
    ).toEqual([{ is_active: 1, role: "owner" }]);
    const after = await captures();
    expect(after.map((row) => row.kind)).toEqual([
      "auth.login_otp",
      "auth.welcome",
    ]);
  });

  it("preserves active staff permissions across passwordless sign-in", async () => {
    const email = "active-staff@example.invalid";
    await seedUser({
      email,
      emailVerified: true,
      id: "active-staff-1",
      role: "customer",
    });
    await seedStaff({
      id: "staff-active-perms",
      permissions: ["alterations.view", "orders.view"],
      role: "tailor",
      userId: "active-staff-1",
    });
    await requestOtp(email);
    const code = await latestOtpCode(email);
    const verified = await verifyOtp(email, code);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      ok: true,
      redirectTo: "/admin",
      user: { role: "customer", staffRole: "tailor" },
    });
    expect(
      await queryAll(
        "select is_active, permissions, role from staff_members where id='staff-active-perms'"
      )
    ).toEqual([
      {
        is_active: 1,
        permissions: JSON.stringify(["alterations.view", "orders.view"]),
        role: "tailor",
      },
    ]);
  });

  it("does not reactivate a revoked configured owner or promote role-only admins", async () => {
    hoisted.env.ADMIN_EMAILS = "revoked-owner@example.invalid";
    await seedUser({
      email: "revoked-owner@example.invalid",
      emailVerified: true,
      id: "revoked-owner",
      role: "customer",
    });
    await seedStaff({
      id: "staff-revoked-owner",
      isActive: false,
      role: "owner",
      userId: "revoked-owner",
    });
    await requestOtp("revoked-owner@example.invalid");
    const code = await latestOtpCode("revoked-owner@example.invalid");
    const verified = await verifyOtp("revoked-owner@example.invalid", code);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      ok: true,
      redirectTo: "/dashboard",
      user: { role: "customer", staffRole: null },
    });
    expect(
      await queryAll(
        "select is_active, role from staff_members where id='staff-revoked-owner'"
      )
    ).toEqual([{ is_active: 0, role: "owner" }]);
    expect(
      await queryAll(
        "select id from audit_log where action='owner.auto_activated'"
      )
    ).toHaveLength(0);
  });

  it("invalidates the previous code on resend and enforces the resend cooldown", async () => {
    const email = "resend@example.invalid";
    const firstRequest = await requestOtp(email);
    expect(firstRequest.status).toBe(200);
    const firstCode = await latestOtpCode(email);

    const cooledDown = await requestOtp(email);
    expect(cooledDown.status).toBe(429);
    expect(cooledDown.body?.code).toBe("OTP_COOLDOWN");
    expect(await captures()).toHaveLength(1);
    expect(
      await queryAll<{ count: number }>(
        "select count from email_otp_rate_limits where key=?",
        `request:email:${email}`
      )
    ).toEqual([{ count: 1 }]);

    await clearCooldowns();
    const secondRequest = await requestOtp(email);
    expect(secondRequest.status).toBe(200);
    const secondCode = await latestOtpCode(email);
    expect(await captures()).toHaveLength(2);

    // Old code is now invalid; the rotated code signs in.
    const stale = await verifyOtp(email, firstCode);
    expect(stale.status).toBe(400);
    const fresh = await verifyOtp(email, secondCode);
    expect(fresh.status).toBe(200);
    expect(fresh.body).toMatchObject({ ok: true, redirectTo: "/dashboard" });
  });

  it("does not consume request budget while requests are in resend cooldown", async () => {
    const email = "cooldown-budget@example.invalid";
    const ip = "198.51.100.44";
    const first = await requestOtp(email, ip);
    expect(first.status).toBe(200);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- cooldown retries are sequential
      const cooledDown = await requestOtp(email, ip);
      expect(cooledDown.status).toBe(429);
      expect(cooledDown.body?.code).toBe("OTP_COOLDOWN");
    }
    expect(
      await queryAll<{ count: number }>(
        "select count from email_otp_rate_limits where key=?",
        `request:email:${email}`
      )
    ).toEqual([{ count: 1 }]);

    // The remaining four successful requests in the window still work; the
    // sixth is rate-limited without pushing the stored count past the cap.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- budget fills sequentially
      await clearCooldowns();
      // oxlint-disable-next-line no-await-in-loop -- budget fills sequentially
      const accepted = await requestOtp(email, ip);
      expect(accepted.status).toBe(200);
    }
    await clearCooldowns();
    const limited = await requestOtp(email, ip);
    expect(limited.status).toBe(429);
    expect(limited.body?.code).toBe("OTP_RATE_LIMITED");
    expect(
      await queryAll<{ count: number }>(
        "select count from email_otp_rate_limits where key=?",
        `request:email:${email}`
      )
    ).toEqual([{ count: 5 }]);
  });

  it("rejects expired codes and caps wrong-code attempts per code", async () => {
    const email = "expired@example.invalid";
    await requestOtp(email);
    const expiredCode = await latestOtpCode(email);
    await run(
      `update email_otp_codes set expires_at = ${Date.now() - 1000} where email='${email}'`
    );
    const expired = await verifyOtp(email, expiredCode);
    expect(expired.status).toBe(400);
    expect(expired.body?.code).toBe("INVALID_OTP");

    await clearCooldowns();
    await requestOtp("attempts@example.invalid");
    const attemptsCode = await latestOtpCode("attempts@example.invalid");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- attempt cap is sequential
      const response = await verifyOtp(
        "attempts@example.invalid",
        wrongCode(attemptsCode, attempt + 1)
      );
      expect(response.status).toBe(400);
    }
    expect(
      await queryAll(
        "select id from email_otp_codes where email='attempts@example.invalid'"
      )
    ).toHaveLength(0);
    const afterCap = await verifyOtp("attempts@example.invalid", attemptsCode);
    expect(afterCap.status).toBe(400);
    expect(afterCap.body?.code).toBe("INVALID_OTP");
    expect(
      await queryAll(
        "select id from user where email='attempts@example.invalid'"
      )
    ).toHaveLength(0);
  });

  it("applies request and verification rate limits per email and IP", async () => {
    const email = "limits@example.invalid";
    for (let request = 1; request <= 5; request += 1) {
      // oxlint-disable-next-line no-await-in-loop -- rate window is sequential
      await clearCooldowns();
      // oxlint-disable-next-line no-await-in-loop -- rate window is sequential
      const response = await requestOtp(email);
      expect(response.status).toBe(200);
    }
    await clearCooldowns();
    const emailLimited = await requestOtp(email);
    expect(emailLimited.status).toBe(429);
    expect(emailLimited.body?.code).toBe("OTP_RATE_LIMITED");
    // Rejected requests release the reserved cooldown so the next attempt
    // still reports OTP_RATE_LIMITED rather than OTP_COOLDOWN.
    expect(
      await queryAll(
        "select key from email_otp_rate_limits where key='cooldown:limits@example.invalid'"
      )
    ).toHaveLength(0);
    const stillLimited = await requestOtp(email);
    expect(stillLimited.status).toBe(429);
    expect(stillLimited.body?.code).toBe("OTP_RATE_LIMITED");

    for (let index = 1; index <= 10; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- IP window is sequential
      await clearCooldowns();
      // oxlint-disable-next-line no-await-in-loop -- IP window is sequential
      const response = await requestOtp(
        `ip-${index}@example.invalid`,
        "203.0.113.77"
      );
      expect(response.status).toBe(200);
    }
    await clearCooldowns();
    const ipLimited = await requestOtp("ip-11@example.invalid", "203.0.113.77");
    expect(ipLimited.status).toBe(429);
    expect(ipLimited.body?.code).toBe("OTP_RATE_LIMITED");

    // Verification attempts are rate-limited per email too.
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- rate window is sequential
      const response = await verifyOtp(
        "verify-limit@example.invalid",
        "000000"
      );
      expect(response.status).toBe(400);
    }
    const verifyLimited = await verifyOtp(
      "verify-limit@example.invalid",
      "000000"
    );
    expect(verifyLimited.status).toBe(429);
    expect(verifyLimited.body?.code).toBe("OTP_RATE_LIMITED");
  });

  it("returns generic responses for new, existing, unknown and banned inboxes", async () => {
    await seedUser({
      email: "banned@example.invalid",
      emailVerified: true,
      id: "banned-1",
    });
    await database
      .update(schema.user)
      .set({ banReason: "test", banned: true })
      .where(eq(schema.user.id, "banned-1"));

    const fresh = await requestOtp("brand-new@example.invalid");
    const existing = await requestOtp("existing@example.invalid");
    const banned = await requestOtp("banned@example.invalid");
    expect(fresh.status).toBe(200);
    expect(existing.status).toBe(200);
    expect(banned.status).toBe(200);
    expect(fresh.body).toEqual(existing.body);
    expect(fresh.body).toEqual(banned.body);
    const capturedAfterRequests = await captures();
    const recipients = capturedAfterRequests.map((row) => row.recipient);
    expect(recipients).toEqual([
      "brand-new@example.invalid",
      "existing@example.invalid",
    ]);

    const unknownVerify = await verifyOtp(
      "never-seen@example.invalid",
      "123456",
      "198.51.100.21"
    );
    const bannedVerify = await verifyOtp(
      "banned@example.invalid",
      "123456",
      "198.51.100.22"
    );
    expect(unknownVerify.status).toBe(400);
    expect(bannedVerify.status).toBe(400);
    expect(unknownVerify.body).toEqual(bannedVerify.body);

    // A code issued before a ban is rejected and removed after the ban.
    await seedUser({
      email: "banned-later@example.invalid",
      emailVerified: true,
      id: "banned-later",
    });
    await requestOtp("banned-later@example.invalid");
    const code = await latestOtpCode("banned-later@example.invalid");
    await database
      .update(schema.user)
      .set({ banReason: "test ban", banned: true })
      .where(eq(schema.user.id, "banned-later"));
    const bannedAfterIssue = await verifyOtp(
      "banned-later@example.invalid",
      code
    );
    expect(bannedAfterIssue.status).toBe(400);
    expect(bannedAfterIssue.body?.code).toBe("INVALID_OTP");
    expect(
      await queryAll("select id from session where user_id='banned-later'")
    ).toHaveLength(0);
    expect(
      await queryAll(
        "select id from email_otp_codes where email='banned-later@example.invalid'"
      )
    ).toHaveLength(0);
  });

  it("requires a valid server-verified Turnstile token on code requests when configured", async () => {
    const originalFetch = globalThis.fetch;
    hoisted.env.TURNSTILE_SECRET_KEY = "turnstile-test-secret";
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = new URLSearchParams(String(init?.body ?? ""));
        const valid = body.get("response") === "valid-token";
        return {
          json: async () =>
            valid
              ? {
                  action: "login",
                  hostname: "pr-18.reluxury.shop",
                  success: true,
                }
              : { success: false },
          ok: true,
        } as Response;
      }
    );
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const email = "captcha@example.invalid";
      const missing = await requestOtp(email);
      expect(missing.status).toBe(400);
      expect(missing.body?.code).toBe("CAPTCHA_FAILED");
      expect(fetchMock).not.toHaveBeenCalled();

      const invalid = await requestOtp(email, "198.51.100.10", "bad-token");
      expect(invalid.status).toBe(400);
      expect(invalid.body?.code).toBe("CAPTCHA_FAILED");
      expect(await captures()).toHaveLength(0);

      // Failed captcha checks do not consume the cooldown or rate budget.
      const valid = await requestOtp(email, "198.51.100.10", "valid-token");
      expect(valid.status).toBe(200);
      expect(await captures()).toHaveLength(1);
      const code = await latestOtpCode(email);
      const verified = await verifyOtp(email, code);
      expect(verified.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
      delete hoisted.env.TURNSTILE_SECRET_KEY;
    }
  });

  it("fails closed in production when the Turnstile secret is missing", async () => {
    hoisted.env.APP_ENV = "production";
    hoisted.env.MAIL_MODE = "capture";
    delete hoisted.env.TURNSTILE_SECRET_KEY;
    const result = await requestOtp("captcha-prod@example.invalid");
    expect(result.status).toBe(400);
    expect(result.body?.code).toBe("CAPTCHA_FAILED");
  });

  it("allows Turnstile hostnames from the configured app domain only", async () => {
    const originalFetch = globalThis.fetch;
    hoisted.env.APP_ENV = "production";
    hoisted.env.MAIL_MODE = "cloudflare";
    hoisted.env.EMAIL = { send: hoisted.emailSend };
    hoisted.emailSend.mockResolvedValue({ messageId: "cf-domain" });
    hoisted.env.APP_DOMAIN = "shop.example.test";
    hoisted.env.BETTER_AUTH_URL = "https://www.shop.example.test";
    hoisted.env.CORS_ORIGIN = "https://www.shop.example.test";
    hoisted.env.TURNSTILE_SECRET_KEY = "turnstile-test-secret";
    let hostname = "www.shop.example.test";
    globalThis.fetch = vi.fn(async () => ({
      json: async () => ({ action: "login", hostname, success: true }),
      ok: true,
    })) as unknown as typeof fetch;
    try {
      const accepted = await requestOtp(
        "domain-ok@example.invalid",
        "198.51.100.20",
        "valid-token"
      );
      expect(accepted.status).toBe(200);

      hostname = "reluxury.shop";
      const rejected = await requestOtp(
        "domain-bad@example.invalid",
        "198.51.100.21",
        "valid-token"
      );
      expect(rejected.status).toBe(400);
      expect(rejected.body?.code).toBe("CAPTCHA_FAILED");
    } finally {
      globalThis.fetch = originalFetch;
      delete hoisted.env.EMAIL;
      delete hoisted.env.TURNSTILE_SECRET_KEY;
      hoisted.env.BETTER_AUTH_URL = "https://pr-18.reluxury.shop";
      hoisted.env.CORS_ORIGIN = "https://pr-18.reluxury.shop";
    }
  });

  it("returns a retryable error without consuming OTP state when production mail is unconfigured", async () => {
    const originalFetch = globalThis.fetch;
    hoisted.env.APP_ENV = "production";
    hoisted.env.MAIL_MODE = "cloudflare";
    hoisted.env.TURNSTILE_SECRET_KEY = "turnstile-test-secret";
    delete hoisted.env.EMAIL;
    globalThis.fetch = vi.fn(async () => ({
      json: async () => ({
        action: "login",
        hostname: "pr-18.reluxury.shop",
        success: true,
      }),
      ok: true,
    })) as unknown as typeof fetch;
    try {
      const result = await requestOtp(
        "no-mail@example.invalid",
        "198.51.100.11",
        "valid-token"
      );
      expect(result.status).toBe(503);
      expect(result.body?.code).toBe("OTP_DELIVERY_UNAVAILABLE");
      expect(
        await queryAll(
          "select id from email_otp_codes where email=?",
          "no-mail@example.invalid"
        )
      ).toHaveLength(0);
      expect(
        await queryAll(
          "select key from email_otp_rate_limits where key like '%no-mail@example.invalid%'"
        )
      ).toHaveLength(0);
      expect(await captures()).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
      delete hoisted.env.TURNSTILE_SECRET_KEY;
    }
  });

  it("discards an undelivered code and releases cooldown when the mail provider fails", async () => {
    const originalFetch = globalThis.fetch;
    hoisted.env.MAIL_MODE = "cloudflare";
    hoisted.env.EMAIL = { send: hoisted.emailSend };
    hoisted.env.TURNSTILE_SECRET_KEY = "turnstile-test-secret";
    hoisted.emailSend.mockRejectedValue(new Error("provider down"));
    globalThis.fetch = vi.fn(async () => ({
      json: async () => ({
        action: "login",
        hostname: "pr-18.reluxury.shop",
        success: true,
      }),
      ok: true,
    })) as unknown as typeof fetch;
    try {
      const result = await requestOtp(
        "mail-fail@example.invalid",
        "198.51.100.12",
        "valid-token"
      );
      expect(result.status).toBe(503);
      expect(result.body?.code).toBe("OTP_DELIVERY_UNAVAILABLE");
      expect(
        await queryAll(
          "select id from email_otp_codes where email=?",
          "mail-fail@example.invalid"
        )
      ).toHaveLength(0);
      expect(
        await queryAll(
          "select key from email_otp_rate_limits where key=?",
          "cooldown:mail-fail@example.invalid"
        )
      ).toHaveLength(0);
      const refunded = await queryAll<{ count: number; key: string }>(
        "select key, count from email_otp_rate_limits where key in (?, ?)",
        "request:email:mail-fail@example.invalid",
        "request:ip:198.51.100.12"
      );
      expect(refunded).toHaveLength(2);
      expect(refunded.every((row) => row.count === 0)).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      delete hoisted.env.EMAIL;
      delete hoisted.env.TURNSTILE_SECRET_KEY;
    }
  });

  it("supports invite acceptance, staff routing and revoked-staff sign-in", async () => {
    const email = "invitee-otp@example.invalid";
    await call(adminInviteStaff, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: { email, name: "Invitee OTP", role: "tailor" },
    });
    const inviteCaptures = await captures();
    const invite = inviteCaptures.find((row) => row.kind === "staff.invite");
    const token = /accept-invite\?token=([A-Za-z0-9-]+)/.exec(
      invite?.html ?? ""
    )?.[1];
    expect(token).toBeTruthy();

    await requestOtp(email);
    const code = await latestOtpCode(email);
    const firstLogin = await verifyOtp(email, code);
    expect(firstLogin.status).toBe(200);
    expect(firstLogin.body).toMatchObject({
      ok: true,
      redirectTo: "/dashboard",
    });
    const createdUser = await queryAll<{ id: string }>(
      "select id from user where email=?",
      email
    );
    expect(createdUser).toHaveLength(1);
    const userId = createdUser[0]?.id ?? "";
    await seedSession("s-invite-otp", userId, "tok-invite-otp");

    const accepted = await call<{ success: boolean }>(acceptStaffInvite, {
      context: sessionContext(
        { email, emailVerified: true, id: userId },
        { sessionId: "s-invite-otp", token: "tok-invite-otp" }
      ),
      data: token,
    });
    expect(accepted.success).toBe(true);

    await clearCooldowns();
    await requestOtp(email);
    const staffCode = await latestOtpCode(email);
    const staffLogin = await verifyOtp(email, staffCode);
    expect(staffLogin.status).toBe(200);
    expect(staffLogin.body).toMatchObject({
      ok: true,
      redirectTo: "/admin",
      user: { role: "customer", staffRole: "tailor" },
    });

    // Revoking the staff member drops them back to the customer dashboard
    // even though their passwordless sign-in still succeeds.
    const staffRow = await queryAll<{ id: string }>(
      "select id from staff_members where user_id=?",
      userId
    );
    await call(adminUpdateStaff, {
      context: sessionContext(ownerUser, { staff: ownerStaff }),
      data: { id: staffRow[0]?.id, isActive: false },
    });
    expect(
      await queryAll("select id from session where user_id=?", userId)
    ).toHaveLength(0);

    await clearCooldowns();
    await requestOtp(email);
    const revokedCode = await latestOtpCode(email);
    const revokedLogin = await verifyOtp(email, revokedCode);
    expect(revokedLogin.status).toBe(200);
    expect(revokedLogin.body).toMatchObject({
      ok: true,
      redirectTo: "/dashboard",
      user: { role: "customer", staffRole: null },
    });
  });

  it("provisions a Stripe customer on OTP verify once per account", async () => {
    const originalFetch = globalThis.fetch;
    const previousStripeKey = hoisted.env.STRIPE_SECRET_KEY;
    const previousStripeMode = hoisted.env.STRIPE_MODE;
    hoisted.env.STRIPE_SECRET_KEY = "sk_test_reluxury_auth_unit";
    hoisted.env.STRIPE_MODE = "test";
    const stripeCustomers = new Map<string, { id: string }>();
    const idempotentCustomers = new Map<string, string>();
    const stripeCalls: {
      body: string;
      headers: Record<string, string>;
      method: string;
      path: string;
    }[] = [];
    let sequence = 0;
    globalThis.fetch = vi.fn(
      // oxlint-disable-next-line eslint/complexity -- test mock routes the Stripe customer and webhook endpoints
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (!url.startsWith("https://api.stripe.com/v1")) {
          throw new Error(`Unexpected fetch: ${url}`);
        }
        const parsed = new URL(url);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const rawBody = init?.body ? String(init.body) : "";
        stripeCalls.push({
          body: rawBody,
          headers,
          method,
          path: parsed.pathname,
        });
        if (method === "GET" && parsed.pathname === "/v1/customers/search") {
          const query = parsed.searchParams.get("query") ?? "";
          const userId = /metadata\["userId"\]:\s*"([^"]+)"/.exec(query)?.[1];
          const found = [...stripeCustomers.values()].filter(
            (customer) => userId && customer.id === `cus_${userId}`
          );
          return Response.json({ data: found });
        }
        if (method === "POST" && parsed.pathname === "/v1/customers") {
          const body = new URLSearchParams(rawBody);
          const idempotencyKey = headers["Idempotency-Key"];
          const existingId = idempotencyKey
            ? idempotentCustomers.get(idempotencyKey)
            : undefined;
          if (existingId) {
            return Response.json({ id: existingId });
          }
          sequence += 1;
          const id = `cus_auth_${sequence}`;
          stripeCustomers.set(id, { id });
          if (idempotencyKey) {
            idempotentCustomers.set(idempotencyKey, id);
          }
          return Response.json({
            email: body.get("email"),
            id,
            metadata: {
              customerType: body.get("metadata[customerType]"),
              userId: body.get("metadata[userId]"),
            },
          });
        }
        const retrieveMatch = /^\/v1\/customers\/([^/]+)$/.exec(
          parsed.pathname
        );
        if (method === "GET" && retrieveMatch?.[1]) {
          const customer = stripeCustomers.get(retrieveMatch[1]);
          if (!customer) {
            return Response.json(
              { error: { message: "missing" } },
              { status: 404 }
            );
          }
          return Response.json(customer);
        }
        throw new Error(`Unhandled Stripe request: ${method} ${url}`);
      }
    ) as unknown as typeof fetch;
    try {
      const existingEmail = "existing-stripe@example.invalid";
      await seedUser({ email: existingEmail, id: "existing-stripe-user" });
      await requestOtp(existingEmail);
      const existingCode = await latestOtpCode(existingEmail);
      const existingLogin = await verifyOtp(existingEmail, existingCode);
      expect(existingLogin.status).toBe(200);
      expect(
        await queryAll(
          "select stripe_customer_id from user where id='existing-stripe-user'"
        )
      ).toEqual([{ stripe_customer_id: "cus_auth_1" }]);
      const createCalls = () =>
        stripeCalls.filter(
          (stripeCall) =>
            stripeCall.method === "POST" && stripeCall.path === "/v1/customers"
        );
      expect(createCalls()).toHaveLength(1);
      const createBody = new URLSearchParams(createCalls()[0]?.body ?? "");
      expect(createBody.get("metadata[userId]")).toBe("existing-stripe-user");
      expect(createBody.get("metadata[customerType]")).toBe("user");
      expect(createCalls()[0]?.headers["Idempotency-Key"]).toBe(
        "reluxury-stripe-customer-existing-stripe-user"
      );

      // Returning sign-in trusts and reuses the stored customer.
      await clearCooldowns();
      await requestOtp(existingEmail);
      const returnCode = await latestOtpCode(existingEmail);
      const returnLogin = await verifyOtp(existingEmail, returnCode);
      expect(returnLogin.status).toBe(200);
      expect(createCalls()).toHaveLength(1);

      // A brand-new OTP signup is provisioned exactly once as well.
      const newEmail = "new-stripe@example.invalid";
      await requestOtp(newEmail);
      const newCode = await latestOtpCode(newEmail);
      const newLogin = await verifyOtp(newEmail, newCode);
      expect(newLogin.status).toBe(200);
      expect(
        await queryAll(
          "select stripe_customer_id from user where email=?",
          newEmail
        )
      ).toEqual([{ stripe_customer_id: "cus_auth_2" }]);
      const [newUserRow] = await queryAll<{
        id: string;
        stripe_customer_id: string;
      }>("select id, stripe_customer_id from user where email=?", newEmail);
      const newUserCreates = createCalls().filter((stripeCall) =>
        stripeCall.body.includes("new-stripe%40example.invalid")
      );
      expect(newUserCreates).toHaveLength(1);
      expect(newUserCreates[0]?.headers["Idempotency-Key"]).toBe(
        `reluxury-stripe-customer-${newUserRow?.id ?? ""}`
      );
      expect(
        new URLSearchParams(newUserCreates[0]?.body ?? "").get(
          "metadata[userId]"
        )
      ).toBe(newUserRow?.id);
      expect(createCalls()).toHaveLength(2);
      expect(stripeCustomers.size).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      if (previousStripeKey === undefined) {
        delete hoisted.env.STRIPE_SECRET_KEY;
      } else {
        hoisted.env.STRIPE_SECRET_KEY = previousStripeKey;
      }
      if (previousStripeMode === undefined) {
        delete hoisted.env.STRIPE_MODE;
      } else {
        hoisted.env.STRIPE_MODE = previousStripeMode;
      }
    }
  });
});

describe("payment notification outbox dispatch", () => {
  async function seedOutboxRow() {
    await seedUser({
      email: "buyer@example.invalid",
      emailVerified: true,
      id: "buyer",
    });
    await database.insert(schema.orders).values({
      email: "buyer@example.invalid",
      id: "ord-1",
      name: "Buyer",
      orderNumber: "RX-1",
      paymentStatus: "paid",
      status: "confirmed",
      subtotal: 10,
      total: 10,
      updatedAt: new Date(),
      userId: "buyer",
    });
    await database.insert(schema.notificationOutbox).values({
      dedupeKey: "order_confirmation",
      html: "<p>Confirmed</p>",
      id: "outbox-1",
      kind: "order_confirmation",
      orderId: "ord-1",
      recipient: "buyer@example.invalid",
      status: "captured",
      subject: "Order confirmed",
    });
  }

  it("keeps outbox rows captured in capture mode", async () => {
    await seedOutboxRow();
    const result = await dispatchNotificationOutbox(
      database as unknown as AppDb
    );
    expect(result).toEqual({ failed: 0, sent: 0, skipped: true });
    expect(hoisted.emailSend).not.toHaveBeenCalled();
    expect(
      await queryAll(
        "select status from notification_outbox where id='outbox-1'"
      )
    ).toEqual([{ status: "captured" }]);
  });

  it("sends outbox rows through Cloudflare mail in cloudflare mode", async () => {
    await seedOutboxRow();
    hoisted.env.MAIL_MODE = "cloudflare";
    hoisted.env.EMAIL = { send: hoisted.emailSend };
    hoisted.emailSend.mockResolvedValue({ messageId: "cf-outbox-1" });
    const result = await dispatchNotificationOutbox(
      database as unknown as AppDb
    );
    expect(result).toEqual({ failed: 0, sent: 1, skipped: false });
    expect(hoisted.emailSend).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: "Order confirmed",
        to: "buyer@example.invalid",
      })
    );
    expect(
      await queryAll(
        "select status from notification_outbox where id='outbox-1'"
      )
    ).toEqual([{ status: "sent" }]);
  });
});

describe("private owner onboarding", () => {
  it("rejects anonymous users, customers, restricted staff and inactive owners", async () => {
    const cases = [
      { session: null },
      sessionContext({ email: "qa@example.invalid", id: "qa" }),
      sessionContext(ownerUser, { staff: { ...ownerStaff, role: "tailor" } }),
      sessionContext(ownerUser, { staff: { ...ownerStaff, isActive: false } }),
      sessionContext(ownerUser, { banned: true, staff: ownerStaff }),
    ];
    for (const context of cases) {
      await expect(call(getOnboarding, { context })).rejects.toThrow(
        "Forbidden"
      );
      await expect(
        call(saveOnboardingStep, {
          context,
          data: { patch: { confirmed: true }, step: "profile" },
        })
      ).rejects.toThrow("Forbidden");
    }
  });

  it("preserves concurrent field edits and exposes owner progress read-only to admins", async () => {
    const context = sessionContext(ownerUser, { staff: ownerStaff });
    const save = (patch: object) =>
      call(saveOnboardingStep, { context, data: { patch, step: "profile" } });
    await Promise.all([
      save({ confirmed: true }),
      save({ help: true, note: "Check the hours" }),
    ]);
    const admin = sessionContext(
      { email: "qa-admin@example.invalid", id: "qa-admin" },
      { staff: { ...ownerStaff, id: "qa-admin", role: "admin" } }
    );
    vi.mocked(readBusinessContact).mockResolvedValueOnce({
      address: "Fixture address",
      businessName: "Fixture store",
      email: "store@example.invalid",
      hours: "9 to 5",
      phone: "555-0100",
    });
    const data = await call<Onboarding>(getOnboarding, { context: admin });
    expect(data.owners[0]?.steps.profile).toEqual({
      confirmed: true,
      help: true,
      note: "Check the hours",
    });
    expect(data.snapshot.stripeConfigured).toBe(false);
    await expect(
      call(saveOnboardingStep, {
        context: admin,
        data: { patch: { confirmed: false }, step: "profile" },
      })
    ).rejects.toThrow("Forbidden");
  });
});

describe("idempotent guest cart merge", () => {
  it("applies a merge token once and rolls back replays atomically", async () => {
    await run(
      "insert into products(id,title,slug,price,quantity,is_active,created_at,updated_at) values('merge-coat','Merge Coat','merge-coat',100,5,1,1,1) on conflict do nothing"
    );
    const context = sessionContext(ownerUser, { staff: ownerStaff });
    const mergeToken = crypto.randomUUID();

    const first = (await call(mergeGuestCartIntoUserCart, {
      context,
      data: {
        items: [{ productId: "merge-coat", quantity: 2, size: null }],
        mergeToken,
      },
    })) as { duplicate?: boolean; success: boolean };
    expect(first).toEqual({ success: true });
    expect(
      await queryAll(
        "select product_id, quantity, size from cart_items where user_id=?",
        ownerUser.id
      )
    ).toEqual([{ product_id: "merge-coat", quantity: 2, size: null }]);

    const replay = (await call(mergeGuestCartIntoUserCart, {
      context,
      data: {
        items: [{ productId: "merge-coat", quantity: 2, size: null }],
        mergeToken,
      },
    })) as { duplicate?: boolean; success: boolean };
    expect(replay).toEqual({ duplicate: true, success: true });
    expect(
      await queryAll(
        "select quantity from cart_items where user_id=?",
        ownerUser.id
      )
    ).toEqual([{ quantity: 2 }]);
    expect(
      await queryAll(
        "select merge_token from cart_merges where user_id=?",
        ownerUser.id
      )
    ).toEqual([{ merge_token: mergeToken }]);

    // A fresh snapshot (for example after the shopper edits the guest cart)
    // uses a new token and merges normally.
    await call(mergeGuestCartIntoUserCart, {
      context,
      data: {
        items: [{ productId: "merge-coat", quantity: 1, size: null }],
        mergeToken: crypto.randomUUID(),
      },
    });
    expect(
      await queryAll(
        "select quantity from cart_items where user_id=?",
        ownerUser.id
      )
    ).toEqual([{ quantity: 3 }]);
  });

  it("upserts cart variants and collapses duplicate snapshot entries", async () => {
    await run(
      "insert into products(id,title,slug,price,quantity,is_active,created_at,updated_at) values('merge-bag','Merge Bag','merge-bag',100,5,1,1,1) on conflict do nothing"
    );
    const context = sessionContext(ownerUser, { staff: ownerStaff });

    await call(addToCart, {
      context,
      data: { productId: "merge-bag", quantity: 1, size: "M" },
    });
    await call(addToCart, {
      context,
      data: { productId: "merge-bag", quantity: 2, size: "M" },
    });
    await call(addToCart, {
      context,
      data: { productId: "merge-bag", quantity: 1, size: null },
    });
    expect(
      await queryAll(
        "select quantity, size from cart_items where user_id=? and product_id='merge-bag' order by coalesce(size, '')",
        ownerUser.id
      )
    ).toEqual([
      { quantity: 1, size: null },
      { quantity: 3, size: "M" },
    ]);

    await call(mergeGuestCartIntoUserCart, {
      context,
      data: {
        items: [
          { productId: "merge-bag", quantity: 2, size: "M" },
          { productId: "merge-bag", quantity: 1, size: "M" },
        ],
        mergeToken: crypto.randomUUID(),
      },
    });
    expect(
      await queryAll(
        "select quantity, size from cart_items where user_id=? and product_id='merge-bag' order by coalesce(size, '')",
        ownerUser.id
      )
    ).toEqual([
      { quantity: 1, size: null },
      { quantity: 6, size: "M" },
    ]);
  });
});
