import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import * as schema from "@reluxury/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  adminBulkDeleteProducts,
  adminCreateProduct,
  adminDeleteProduct,
  adminDeleteProductImage,
} from "@/functions/admin";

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
vi.mock("@/lib/db", () => ({ requireDb: vi.fn((database) => database) }));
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

  it("archives a product linked to an order so it stops appearing in the catalog", async () => {
    const slug = `linked-order-${crypto.randomUUID()}`;
    const created = await call(adminCreateProduct, {
      context: ownerContext,
      data: {
        condition: "good",
        featured: false,
        gender: "women",
        isActive: true,
        price: 45,
        quantity: 1,
        slug,
        title: "Linked dress",
      },
    });
    expect(created).toMatchObject({ success: true });
    const [product] = await database
      .select()
      .from(schema.products)
      .where(eq(schema.products.slug, slug));
    expect(product).toBeDefined();

    const orderId = `test-order-${crypto.randomUUID()}`;
    await database.insert(schema.orders).values({
      email: "customer@example.invalid",
      id: orderId,
      name: "Test customer",
      orderNumber: `TEST-${crypto.randomUUID()}`,
      subtotal: 45,
      total: 45,
      updatedAt: new Date(),
    });
    await database.insert(schema.orderItems).values({
      id: `test-order-item-${crypto.randomUUID()}`,
      orderId,
      price: 45,
      productId: product.id,
      quantity: 1,
      title: "Linked dress",
    });

    const result = await call(adminDeleteProduct, {
      context: ownerContext,
      data: product.id,
    });

    expect(result).toMatchObject({ archived: true, success: true });
    const [archived] = await database
      .select()
      .from(schema.products)
      .where(eq(schema.products.id, product.id));
    expect(archived?.isActive).toBe(false);
    const retainedOrderItems = await database
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.productId, product.id));
    expect(retainedOrderItems).toHaveLength(1);
  });

  it("archives linked products and deletes unlinked products in a bulk removal", async () => {
    const linkedSlug = `bulk-linked-${crypto.randomUUID()}`;
    const unlinkedSlug = `bulk-unlinked-${crypto.randomUUID()}`;
    for (const [slug, title] of [
      [linkedSlug, "Bulk linked dress"],
      [unlinkedSlug, "Bulk unlinked dress"],
    ]) {
      await call(adminCreateProduct, {
        context: ownerContext,
        data: {
          condition: "good",
          featured: false,
          gender: "women",
          isActive: true,
          price: 45,
          quantity: 1,
          slug,
          title,
        },
      });
    }
    const [linkedProduct] = await database
      .select()
      .from(schema.products)
      .where(eq(schema.products.slug, linkedSlug));
    const [unlinkedProduct] = await database
      .select()
      .from(schema.products)
      .where(eq(schema.products.slug, unlinkedSlug));
    expect(linkedProduct).toBeDefined();
    expect(unlinkedProduct).toBeDefined();

    const orderId = `bulk-test-order-${crypto.randomUUID()}`;
    await database.insert(schema.orders).values({
      email: "customer@example.invalid",
      id: orderId,
      name: "Test customer",
      orderNumber: `BULK-TEST-${crypto.randomUUID()}`,
      subtotal: 45,
      total: 45,
      updatedAt: new Date(),
    });
    await database.insert(schema.orderItems).values({
      id: `bulk-test-order-item-${crypto.randomUUID()}`,
      orderId,
      price: 45,
      productId: linkedProduct.id,
      quantity: 1,
      title: "Bulk linked dress",
    });

    const result = await call(adminBulkDeleteProducts, {
      context: ownerContext,
      data: [linkedProduct.id, unlinkedProduct.id],
    });

    expect(result).toMatchObject({
      archived: 1,
      deleted: 1,
      success: true,
    });
    const [archived] = await database
      .select()
      .from(schema.products)
      .where(eq(schema.products.id, linkedProduct.id));
    expect(archived?.isActive).toBe(false);
    const deleted = await database
      .select()
      .from(schema.products)
      .where(eq(schema.products.id, unlinkedProduct.id));
    expect(deleted).toHaveLength(0);
  });

  it("includes an active Bottoms category for product forms", async () => {
    const [bottoms] = await database
      .select()
      .from(schema.categories)
      .where(eq(schema.categories.slug, "bottoms"));

    expect(bottoms).toMatchObject({ isActive: true, name: "Bottoms" });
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
