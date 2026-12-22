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

import { adminGetAlterations, adminUpdateAlteration } from "@/functions/admin";
import {
  createAlterationBooking,
  getMyAlterationBookings,
} from "@/functions/alterations";
import { notifyAdmin } from "@/lib/admin-notify";
import { auditAction } from "@/lib/audit";

const hoisted = vi.hoisted(() => ({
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
vi.mock("@reluxury/env/server", () => ({ env: hoisted.env }));
vi.mock("@/lib/audit", () => ({ auditAction: vi.fn() }));
vi.mock("@/lib/admin-notify", () => ({ notifyAdmin: vi.fn() }));
vi.mock("@/middleware/auth", () => ({ authMiddleware: {} }));
vi.mock("@/lib/shippo", () => ({ shippo: {} }));
vi.mock("@/lib/notifications", () => ({
  dispatchNotificationOutbox: vi.fn(),
}));
vi.mock("@reluxury/db", () => ({
  createDb: () => database,
  readBusinessContact: vi.fn().mockResolvedValue(null),
}));

let mf: Miniflare;
let database: ReturnType<typeof drizzle<typeof schema>>;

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

async function seedUser(input: { email: string; id: string; name: string }) {
  await database.insert(schema.user).values({
    email: input.email,
    emailVerified: true,
    id: input.id,
    name: input.name,
    role: "customer",
  });
}

async function seedStaff(input: {
  id: string;
  permissions: string[];
  role: "owner" | "tailor" | "fulfillment";
  userId: string;
}) {
  await database.insert(schema.staffMembers).values({
    id: input.id,
    isActive: true,
    permissions: JSON.stringify(input.permissions),
    role: input.role,
    userId: input.userId,
  });
}

function sessionContext(
  user: { email: string; id: string; name: string; role?: string },
  staff: unknown = null
) {
  return {
    session: {
      session: { id: `sess-${user.id}`, token: `tok-${user.id}` },
      staff,
      user: {
        banned: false,
        email: user.email,
        emailVerified: true,
        id: user.id,
        name: user.name,
        role: user.role ?? "customer",
      },
    },
  };
}

async function call<T = unknown>(
  fn: (...args: unknown[]) => T,
  payload: Record<string, unknown>
): Promise<T> {
  return Reflect.apply(fn, null, [payload]) as T;
}

const customerA = {
  email: "alterations-a@example.invalid",
  id: "alt-customer-a",
  name: "Alterations Customer A",
};
const customerB = {
  email: "alterations-b@example.invalid",
  id: "alt-customer-b",
  name: "Alterations Customer B",
};
const ownerUser = {
  email: "owner-inbox@example.invalid",
  id: "alt-owner",
  name: "Shop Owner",
  role: "admin",
};
const tailorUser = {
  email: "tailor@example.invalid",
  id: "alt-tailor",
  name: "Shop Tailor",
};
const fulfillmentUser = {
  email: "fulfillment@example.invalid",
  id: "alt-fulfillment",
  name: "Shop Fulfillment",
};

const ownerStaff = {
  id: "alt-staff-owner",
  isActive: true,
  permissions: [],
  role: "owner",
  title: null,
};
const tailorStaff = {
  id: "alt-staff-tailor",
  isActive: true,
  permissions: ["alterations.manage"],
  role: "tailor",
  title: null,
};
const fulfillmentStaff = {
  id: "alt-staff-fulfillment",
  isActive: true,
  permissions: ["orders.manage"],
  role: "fulfillment",
  title: null,
};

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
  vi.mocked(auditAction).mockClear();
  vi.mocked(notifyAdmin).mockClear();
  for (const table of [
    "mail_captures",
    "staff_members",
    "alteration_bookings",
    "user",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential fixture cleanup
    await run(`delete from ${table}`);
  }
  await seedUser(customerA);
  await seedUser(customerB);
  await seedUser({ ...ownerUser });
  await seedUser({ ...tailorUser });
  await seedUser({ ...fulfillmentUser });
  await seedStaff({
    id: ownerStaff.id,
    permissions: [],
    role: "owner",
    userId: ownerUser.id,
  });
  await seedStaff({
    id: tailorStaff.id,
    permissions: tailorStaff.permissions,
    role: "tailor",
    userId: tailorUser.id,
  });
  await seedStaff({
    id: fulfillmentStaff.id,
    permissions: fulfillmentStaff.permissions,
    role: "fulfillment",
    userId: fulfillmentUser.id,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("alterations booking through customer status and admin completion", () => {
  it("captures the confirmation, notifies admin, and scopes customer status to the owner", async () => {
    const preferredDate = "2027-01-15T15:00:00.000Z";
    await expect(
      call(createAlterationBooking, {
        context: sessionContext(customerA),
        data: {
          itemDescription: "Navy wool suit jacket — take in waist",
          notes: "Keep the original buttons",
          preferredDate,
          preferredTime: "10:00 AM",
          serviceType: "Suit Alterations",
        },
      })
    ).resolves.toEqual({ success: true });

    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    const captures = await queryAll<{
      kind: string;
      recipient: string;
      status: string;
      subject: string;
    }>(
      "select kind, recipient, status, subject from mail_captures order by created_at"
    );
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({
      kind: "tailoring.booking_confirmation",
      recipient: customerA.email,
      status: "captured",
    });

    const mine = (await call(getMyAlterationBookings, {
      context: sessionContext(customerA),
    })) as { itemDescription: string; status: string }[];
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      itemDescription: "Navy wool suit jacket — take in waist",
      status: "pending",
    });

    const otherMine = (await call(getMyAlterationBookings, {
      context: sessionContext(customerB),
    })) as unknown[];
    expect(otherMine).toHaveLength(0);
  });

  it("lets admin and tailor staff quote and complete a booking, with captured status email", async () => {
    await call(createAlterationBooking, {
      context: sessionContext(customerA),
      data: {
        itemDescription: "Linen dress — hem to midi length",
        preferredDate: "2027-02-02T16:00:00.000Z",
        serviceType: "Hemming",
      },
    });
    const [booking] = await queryAll<{ id: string }>(
      "select id from alteration_bookings"
    );
    if (!booking) {
      throw new Error("booking not created");
    }

    // Tailor has alterations.manage and can read the queue.
    const queue = (await call(adminGetAlterations, {
      context: sessionContext(tailorUser, tailorStaff),
    })) as { id: string; status: string }[];
    expect(queue).toHaveLength(1);
    expect(queue[0]?.id).toBe(booking.id);

    await call(adminUpdateAlteration, {
      context: sessionContext(ownerUser, ownerStaff),
      data: {
        adminNotes: "Ready for pickup at front counter",
        id: booking.id,
        price: 28,
        status: "in_progress",
      },
    });
    await call(adminUpdateAlteration, {
      context: sessionContext(tailorUser, tailorStaff),
      data: {
        id: booking.id,
        price: 28,
        status: "completed",
      },
    });

    const [row] = await queryAll<{
      admin_notes: string;
      price: number;
      status: string;
    }>("select admin_notes, price, status from alteration_bookings");
    expect(row).toMatchObject({
      admin_notes: "Ready for pickup at front counter",
      price: 28,
      status: "completed",
    });

    const statusMails = await queryAll<{
      kind: string;
      recipient: string;
    }>(
      "select kind, recipient from mail_captures where kind = 'tailoring.status_update' order by created_at, id"
    );
    expect(statusMails).toHaveLength(2);
    expect(
      statusMails.every((mail) => mail.recipient === customerA.email)
    ).toBe(true);

    // The customer-facing status list shows the final state and quoted price.
    const mine = (await call(getMyAlterationBookings, {
      context: sessionContext(customerA),
    })) as { price: number; status: string }[];
    expect(mine[0]).toMatchObject({ price: 28, status: "completed" });

    expect(auditAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "alteration.updated",
        entityType: "alteration",
      })
    );
  });

  it("denies staff without alterations.manage and unauthenticated callers", async () => {
    await expect(
      call(adminGetAlterations, {
        context: sessionContext(fulfillmentUser, fulfillmentStaff),
      })
    ).rejects.toThrow("alterations.manage");
    await expect(
      call(getMyAlterationBookings, { context: { session: null } })
    ).rejects.toThrow("Unauthorized");

    const [row] = await queryAll<{ id: string }>(
      "select id from alteration_bookings limit 1"
    );
    expect(row).toBeUndefined();
    // Sanity: staff row for tailor is still active after denial path.
    const [tailorRow] = await queryAll<{ is_active: number }>(
      "select is_active from staff_members where id = ?",
      tailorStaff.id
    );
    expect(tailorRow?.is_active).toBe(1);
  });
});
