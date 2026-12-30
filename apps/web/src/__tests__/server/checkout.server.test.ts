import { readFileSync, readdirSync } from "node:fs";

import * as schema from "@reluxury/db/schema";
import { drizzle } from "drizzle-orm/d1";
import { Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";

import {
  adminCreateEvent,
  adminGetOrderById,
  adminGetEventById,
} from "@/functions/admin";
import { createOrder, getOrderById } from "@/functions/orders";
import { getEventBySlug } from "@/functions/store";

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
vi.mock("@/lib/audit", () => ({ auditAction: vi.fn() }));
vi.mock("@/middleware/auth", () => ({ authMiddleware: {} }));
vi.mock("@/lib/shippo", () => ({ shippo: {} }));
vi.mock("@reluxury/env/server", () => ({ env: {} }));
vi.mock("@/lib/admin-notify", () => ({
  notifyAdmin: vi.fn().mockRejectedValue(new Error("offline")),
}));
vi.mock("@reluxury/db", () => ({
  createDb: () => database,
  readBusinessContact: vi.fn().mockRejectedValue(new Error("offline")),
}));
const context = (id: string) => ({ session: { user: { id } } });
let database: ReturnType<typeof drizzle>;

it("commits once, serializes last-seat buyers, and handles concurrent stock conflicts", async () => {
  const mf = new Miniflare({
    compatibilityDate: "2026-05-01",
    d1Databases: ["DB"],
    modules: true,
    script: "export default {fetch(){return new Response()}}",
  });
  try {
    const db = await mf.getD1Database("DB");
    database = drizzle(db, { schema });
    const dir = "../../packages/db/src/alchemy-migrations/";
    for (const f of readdirSync(dir)
      .filter((file) => file.endsWith(".sql"))
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 target
      .sort()) {
      const text = readFileSync(dir + f, "utf-8");
      for (const s of text.split(
        f.startsWith("0012")
          ? "--> statement-breakpoint"
          : /;\s*(?:--> statement-breakpoint)?(?=\s*\n|$)/
      )) {
        if (s.replaceAll(/--.*/g, "").trim()) {
          await db.prepare(s).run();
        }
      }
    }
    const run = (s: string) => db.prepare(s).run();
    const admin = {
      session: {
        staff: {
          id: "staff-row-staff",
          isActive: true,
          permissions: [],
          role: "admin" as const,
          title: null,
        },
        user: { id: "staff", role: "admin" },
      },
    };
    const { id: eventId } = (await Reflect.apply(adminCreateEvent, null, [
      {
        context: admin,
        data: {
          capacity: 3,
          instructor: "QA",
          price: 0,
          slug: "qa",
          startDate: "2100-01-01T00:00:00.000Z",
          title: "QA",
        },
      },
    ])) as { id: string };
    const detail = () => Reflect.apply(getEventBySlug, null, [{ data: "qa" }]);
    expect(await detail()).toMatchObject({
      remaining: 3,
      startDate: new Date("2100-01-01"),
    });
    for (const id of ["a", "b", "c", "d"]) {
      await run(
        `insert into user(id,name,email) values('${id}','QA','${id}@example.invalid')`
      );
      await run(
        `insert into cart_items(id,user_id,product_id,quantity,updated_at) values('${id}','${id}','${eventId}',${({ a: 2, d: 4 } as Record<string, number>)[id] ?? 1},1)`
      );
    }

    const buy = (id: string) =>
      Reflect.apply(createOrder, null, [
        {
          context: context(id),
          data: {
            checkoutKey: id,
            deliveryMethod: "pickup",
            email: `${id}@example.invalid`,
            name: "QA",
          },
        },
      ]) as Promise<{ orderId: string }>;
    await expect(buy("d")).rejects.toThrow();
    const [first, second] = await Promise.all([buy("a"), buy("a")]);
    expect(first).toEqual(second);
    expect(await buy("a")).toEqual(first);
    const read = (id: string) =>
      Reflect.apply(getOrderById, null, [
        { context: context(id), data: first.orderId },
      ]);
    await expect(
      Reflect.apply(adminGetOrderById, null, [
        { context: context("b"), data: first.orderId },
      ])
    ).rejects.toThrow("Forbidden");
    await expect(
      Reflect.apply(adminGetEventById, null, [
        { context: context("a"), data: eventId },
      ])
    ).rejects.toThrow("Forbidden");
    expect(await detail()).toMatchObject({ remaining: 1 });
    expect(await read("b")).toBeUndefined();
    expect(await read("a")).toMatchObject({ items: [{ quantity: 2 }] });
    const outcomes = await Promise.allSettled([buy("b"), buy("c")]);
    expect(await detail()).toMatchObject({ remaining: 0 });
    expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(
      await db
        .prepare(
          "select (select count(*) from orders) as orders,(select sum(seats) from event_registrations) as seats,quantity from products where slug='event-qa'"
        )
        .first()
    ).toEqual({ orders: 2, quantity: 0, seats: 3 });

    await run(
      "insert into products(id,title,slug,price,quantity,is_active,created_at,updated_at) values('stock-race','Stock Race','stock-race',0,1,1,1,1)"
    );
    for (const id of ["e", "f"]) {
      await run(
        `insert into user(id,name,email) values('${id}','QA','${id}@example.invalid')`
      );
      await run(
        `insert into cart_items(id,user_id,product_id,quantity,updated_at) values('${id}','${id}','stock-race',1,1)`
      );
    }

    const stockOutcomes = await Promise.all([buy("e"), buy("f")]);
    expect(stockOutcomes.filter((outcome) => "error" in outcome)).toHaveLength(
      1
    );
    expect(
      stockOutcomes.filter((outcome) => "orderId" in outcome)
    ).toHaveLength(1);
    expect(stockOutcomes.find((outcome) => "error" in outcome)).toEqual({
      error:
        "Your cart includes items that no longer have enough stock. Review your cart and try again.",
    });
    expect(
      await db
        .prepare("select quantity from products where id='stock-race'")
        .first()
    ).toEqual({ quantity: 0 });
    expect(
      await db
        .prepare(
          "select count(*) as count from order_items where product_id='stock-race'"
        )
        .first()
    ).toEqual({ count: 1 });
  } finally {
    await mf.dispose();
  }
}, 20_000);
