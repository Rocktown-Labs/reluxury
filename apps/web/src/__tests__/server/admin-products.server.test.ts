import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import * as schema from "@reluxury/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { adminCreateProduct, adminDeleteProductImage } from "@/functions/admin";

const hoisted = vi.hoisted(() => ({
  env: {
    ADMIN_EMAILS: "admin-products@example.invalid",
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
vi.mock("@reluxury/db", () => ({
  createDb: () => database,
  readBusinessContact: vi.fn().mockResolvedValue(null),
}));
vi.mock("@reluxury/auth/mail", () => ({ sendAppEmail: vi.fn() }));
vi.mock("@reluxury/transactional", () => ({
  EMAIL_FROM: "ReLuxury <hello@example.invalid>",
  tailoringStatusHtml: vi.fn(),
}));
vi.mock("@/functions/store", () => ({
  WORKSHOP_PRODUCT_CATEGORY_ID: "workshop-products",
}));
vi.mock("@/lib/audit", () => ({ auditAction: vi.fn() }));
vi.mock("@/lib/consignment", () => ({
  canSellConsignmentOnline: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ requireDb: vi.fn() }));
vi.mock("@/lib/inventory", () => ({
  LOW_STOCK_THRESHOLD_KEY: "low-stock-threshold",
  readLowStockThreshold: vi.fn(),
}));
vi.mock("@/lib/shift-warnings", () => ({ offShiftWarning: vi.fn() }));
vi.mock("@/lib/shifts", () => ({ shiftCoversCentralDay: vi.fn() }));
vi.mock("@/lib/shippo", () => ({ shippo: {} }));
vi.mock("@/lib/staff-auth", () => ({
  isFullAccess: vi.fn(),
  requireStaffPermission: vi.fn(),
}));
vi.mock("@/middleware/auth", () => ({ authMiddleware: {} }));

let mf: Miniflare;
let database: ReturnType<typeof drizzle<typeof schema>>;

const migrationsDir = resolve(
  import.meta.dirname,
  "../../../../../packages/db/src/alchemy-migrations"
);

async function call<T>(
  fn: (...args: unknown[]) => T,
  payload: Record<string, unknown>
): Promise<T> {
  return Reflect.apply(fn, null, [payload]) as T;
}

const ownerContext = {
  session: {
    staff: {
      id: "admin-products-staff",
      isActive: true,
      permissions: [],
      role: "owner",
    },
    user: {
      email: "admin-products@example.invalid",
      id: "admin-products-owner",
      name: "Test Owner",
      role: "admin",
    },
  },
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
  for (const file of readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 target
    .sort()) {
    const text = readFileSync(resolve(migrationsDir, file), "utf-8");
    const splitPattern = file.startsWith("0012")
      ? "--> statement-breakpoint"
      : /;\s*(?:--> statement-breakpoint)?(?=\s*\n|$)/;
    for (const statement of text.split(splitPattern)) {
      if (statement.replaceAll(/--.*/g, "").trim()) {
        await d1.prepare(statement).run();
      }
    }
  }
});

afterAll(async () => {
  await mf.dispose();
});

describe("admin product error handling", () => {
  it("returns a handled conflict for an existing product slug", async () => {
    const slug = `duplicate-slug-${crypto.randomUUID()}`;
    const data = {
      condition: "good",
      featured: false,
      gender: "women",
      isActive: true,
      price: 45,
      quantity: 1,
      slug,
      title: "Test product",
    };

    const created = await call(adminCreateProduct, {
      context: ownerContext,
      data,
    });
    const duplicate = await call(adminCreateProduct, {
      context: ownerContext,
      data,
    });

    expect(created).toMatchObject({ success: true });
    expect(duplicate).toEqual({
      reason: "duplicate_slug",
      success: false,
    });
    const productsWithSlug = await database
      .select()
      .from(schema.products)
      .where(eq(schema.products.slug, slug));
    expect(productsWithSlug).toHaveLength(1);
  });

  it("treats deleting a missing product image as an idempotent success", async () => {
    await expect(
      call(adminDeleteProductImage, {
        context: ownerContext,
        data: `missing-image-${crypto.randomUUID()}`,
      })
    ).resolves.toEqual({ success: true });
  });
});
