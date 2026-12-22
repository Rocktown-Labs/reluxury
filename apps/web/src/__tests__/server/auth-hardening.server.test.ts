import { readFileSync, readdirSync } from "node:fs";

import {
  getConfiguredAdminEmails,
  getMailTransportMode,
  sendAppEmail,
} from "@reluxury/auth/mail";
import { readBusinessContact } from "@reluxury/db";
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

import { getOnboarding, saveOnboardingStep } from "@/functions/onboarding";
import type { Onboarding } from "@/functions/onboarding";
import { acceptOwnerSetup, requestOwnerSetup } from "@/functions/owner-setup";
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
  readBusinessContact: vi.fn().mockRejectedValue(new Error("offline")),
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
  hoisted.env.MAIL_MODE = "capture";
  hoisted.env.ADMIN_EMAILS = "owner-inbox@example.invalid";
  delete hoisted.env.EMAIL;
  for (const table of [
    "owner_setup_tokens",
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

describe("verified owner setup at the configured inbox", () => {
  it("requires a verified account and the configured inbox", async () => {
    // Non-configured inbox gets a generic success and no mail.
    await seedUser({
      email: "someone@example.invalid",
      emailVerified: true,
      id: "someone",
    });
    const generic = await call<{ requested: boolean }>(requestOwnerSetup, {
      context: sessionContext({
        email: "someone@example.invalid",
        emailVerified: true,
        id: "someone",
      }),
    });
    expect(generic.requested).toBe(true);
    expect(await captures()).toHaveLength(0);

    // Configured but unverified inbox cannot request a link.
    await seedUser({
      email: "unverified-owner@example.invalid",
      emailVerified: false,
      id: "unverified-owner",
    });
    hoisted.env.ADMIN_EMAILS = "unverified-owner@example.invalid";
    await expect(
      call(requestOwnerSetup, {
        context: sessionContext({
          email: "unverified-owner@example.invalid",
          id: "unverified-owner",
        }),
      })
    ).rejects.toThrow("Verify your email");
    expect(await captures()).toHaveLength(0);

    // Empty config disables owner setup entirely.
    hoisted.env.ADMIN_EMAILS = "";
    await expect(
      call(requestOwnerSetup, {
        context: sessionContext(ownerUser, { staff: null }),
      })
    ).resolves.toEqual({ requested: true });
    expect(await captures()).toHaveLength(0);
  });

  it("issues a hashed one-time token to the configured inbox and activates owner access once", async () => {
    // Signed-in staff user uses a fresh owner inbox account. Remove the
    // pre-seeded owner membership so activation is exercised end to end.
    await run("delete from staff_members");
    await call(requestOwnerSetup, {
      context: sessionContext(ownerUser, {
        sessionId: "s-owner",
        token: "tok-owner",
      }),
    });
    const rows = await captures();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("auth.owner_setup");
    expect(rows[0]?.recipient).toBe("owner-inbox@example.invalid");
    const token = /owner-setup\?token=([A-Za-z0-9_-]+)/.exec(
      rows[0]?.html ?? ""
    )?.[1];
    expect(token).toBeTruthy();
    const stored = await queryAll<{ token_hash: string }>(
      "select token_hash from owner_setup_tokens"
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.token_hash).not.toBe(token);

    // A different inbox cannot consume the token.
    await seedUser({
      email: "other-owner@example.invalid",
      emailVerified: true,
      id: "other-owner",
      role: "admin",
    });
    await expect(
      call(acceptOwnerSetup, {
        context: sessionContext({
          email: "other-owner@example.invalid",
          emailVerified: true,
          id: "other-owner",
        }),
        data: token,
      })
    ).rejects.toThrow("invalid or has expired");

    await seedSession("s-owner-other", ownerUser.id, "tok-owner-other");
    await seedSession("s-owner-current", ownerUser.id, "tok-owner-current");
    const accepted = await call<{ success: boolean }>(acceptOwnerSetup, {
      context: sessionContext(ownerUser, {
        sessionId: "s-owner-current",
        token: "tok-owner-current",
      }),
      data: token,
    });
    expect(accepted.success).toBe(true);
    expect(
      await queryAll(
        "select is_active, role from staff_members where user_id=?",
        ownerUser.id
      )
    ).toEqual([{ is_active: 1, role: "owner" }]);
    expect(
      await queryAll(
        "select email_verified, role from user where id=?",
        ownerUser.id
      )
    ).toEqual([{ email_verified: 1, role: "admin" }]);
    expect(
      await queryAll("select id from session where user_id=?", ownerUser.id)
    ).toEqual([{ id: "s-owner-current" }]);

    // Replay is rejected.
    await expect(
      call(acceptOwnerSetup, {
        context: sessionContext(ownerUser, {
          sessionId: "s-owner-current",
          token: "tok-owner-current",
        }),
        data: token,
      })
    ).rejects.toThrow("already been used");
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
