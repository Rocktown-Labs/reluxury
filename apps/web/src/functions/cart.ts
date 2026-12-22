import { createDb } from "@reluxury/db";
import { cartItems, cartMerges, products } from "@reluxury/db/schema";
import { createServerFn } from "@tanstack/react-start";
import { eq, and, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { z } from "zod";

import { getConsignmentSaleBlock } from "@/lib/consignment-store";
import { requireDb, runBatch } from "@/lib/db";
import { authMiddleware } from "@/middleware/auth";

const CART_MERGE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export const getCart = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (!context.session) {
      return [];
    }
    const db = createDb();
    return db.query.cartItems.findMany({
      orderBy: [cartItems.createdAt],
      where: eq(cartItems.userId, context.session.user.id),
      with: {
        product: {
          with: {
            images: {
              limit: 1,
            },
          },
        },
      },
    });
  });

export const addToCart = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      productId: z.string(),
      quantity: z.number().min(1),
      size: z.string().nullable().optional(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    if (!context.session) {
      throw new Error("Unauthorized");
    }
    const db = requireDb(createDb());
    const product = await db.query.products.findFirst({
      where: eq(products.id, data.productId),
    });
    if (!product || !product.isActive) {
      throw new Error("This item is not available");
    }
    const block = await getConsignmentSaleBlock(db, data.productId);
    if (block) {
      throw new Error(block);
    }
    await db
      .insert(cartItems)
      .values({
        id: crypto.randomUUID(),
        productId: data.productId,
        quantity: data.quantity,
        size: data.size ?? null,
        userId: context.session.user.id,
      })
      .onConflictDoUpdate({
        set: { quantity: sql`${cartItems.quantity} + ${data.quantity}` },
        target: [
          cartItems.userId,
          cartItems.productId,
          sql`coalesce(${cartItems.size}, '')`,
        ],
      });

    return { success: true };
  });

export const updateCartItem = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      itemId: z.string(),
      quantity: z.number().min(0),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    if (!context.session) {
      throw new Error("Unauthorized");
    }
    const db = createDb();
    if (data.quantity === 0) {
      await db
        .delete(cartItems)
        .where(
          and(
            eq(cartItems.id, data.itemId),
            eq(cartItems.userId, context.session.user.id)
          )
        );
    } else {
      await db
        .update(cartItems)
        .set({ quantity: data.quantity })
        .where(
          and(
            eq(cartItems.id, data.itemId),
            eq(cartItems.userId, context.session.user.id)
          )
        );
    }
    return { success: true };
  });

export const removeFromCart = createServerFn({ method: "POST" })
  .inputValidator(z.string())
  .middleware([authMiddleware])
  .handler(async ({ context, data: itemId }) => {
    if (!context.session) {
      throw new Error("Unauthorized");
    }
    const db = createDb();
    await db
      .delete(cartItems)
      .where(
        and(
          eq(cartItems.id, itemId),
          eq(cartItems.userId, context.session.user.id)
        )
      );
    return { success: true };
  });

function isDuplicateCartMergeError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const record = current as {
      cause?: unknown;
      code?: unknown;
      message?: unknown;
    };
    const message =
      typeof record.message === "string" ? record.message : String(current);
    const code = typeof record.code === "string" ? record.code : "";
    // Drizzle wraps driver failures (original error on `cause`), and D1 can
    // surface unique violations through either the message or the SQLite code.
    // The merge-token insert is the only constraint in this batch that can
    // conflict (cart item writes are upserts), so any unique violation is a
    // replay of an already-applied snapshot.
    if (
      code.includes("CONSTRAINT_UNIQUE") ||
      message.includes("SQLITE_CONSTRAINT_UNIQUE") ||
      (message.includes("UNIQUE constraint failed") &&
        message.includes("cart_merges"))
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

export const mergeGuestCartIntoUserCart = createServerFn({ method: "POST" })
  .inputValidator(
    z.object({
      items: z
        .array(
          z.object({
            productId: z.string(),
            quantity: z.number().min(1),
            size: z.string().nullable().optional(),
          })
        )
        .max(100),
      // Stable per guest-cart snapshot. Retrying after a lost response or a
      // page reload replays the same token, so the server applies it once.
      mergeToken: z.uuid(),
    })
  )
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    if (!context.session) {
      throw new Error("Unauthorized");
    }

    const db = requireDb(createDb());
    const userId = context.session.user.id;

    // Collapse duplicate product+size entries in the client payload so one
    // snapshot can never schedule two rows for the same cart variant.
    const aggregated = new Map<
      string,
      { productId: string; quantity: number; size: string | null }
    >();
    for (const item of data.items) {
      const size = item.size ?? null;
      const key = JSON.stringify([item.productId, size]);
      const existing = aggregated.get(key);
      if (existing) {
        existing.quantity += item.quantity;
      } else {
        aggregated.set(key, {
          productId: item.productId,
          quantity: item.quantity,
          size,
        });
      }
    }

    const statements: BatchItem<"sqlite">[] = [];
    const entries = [...aggregated.values()];
    // D1 allows only a handful of concurrent connections per invocation, so
    // resolve lookups in small chunks (3 items x 2 queries = 6 connections)
    // instead of fanning out all 100 items at once.
    const LOOKUP_CHUNK_SIZE = 3;
    for (let index = 0; index < entries.length; index += LOOKUP_CHUNK_SIZE) {
      const chunk = entries.slice(index, index + LOOKUP_CHUNK_SIZE);
      const resolved = await Promise.all(
        chunk.map(async (item) => {
          const [product, block] = await Promise.all([
            db.query.products.findFirst({
              where: and(
                eq(products.id, item.productId),
                eq(products.isActive, true)
              ),
            }),
            getConsignmentSaleBlock(db, item.productId),
          ]);
          if (!product || block) {
            return null;
          }
          return {
            statement: db
              .insert(cartItems)
              .values({
                id: crypto.randomUUID(),
                productId: item.productId,
                quantity: item.quantity,
                size: item.size,
                userId,
              })
              // Upsert against the variant unique index so a concurrent add or
              // merge collapses into one row instead of inserting a duplicate.
              .onConflictDoUpdate({
                set: {
                  quantity: sql`${cartItems.quantity} + ${item.quantity}`,
                },
                target: [
                  cartItems.userId,
                  cartItems.productId,
                  sql`coalesce(${cartItems.size}, '')`,
                ],
              }),
          };
        })
      );
      for (const entry of resolved) {
        if (entry) {
          statements.push(entry.statement);
        }
      }
    }

    try {
      // D1 runs a batch as one transaction. The unique merge token insert
      // fails the whole batch on a replay (including a concurrent retry), so
      // items are never added twice; a real failure rolls everything back.
      await runBatch(db, [
        db.insert(cartMerges).values({
          id: crypto.randomUUID(),
          mergeToken: data.mergeToken,
          userId,
        }),
        // Merge retries happen within minutes of sign-in; prune old tokens so
        // the table stays bounded.
        db
          .delete(cartMerges)
          .where(
            and(
              eq(cartMerges.userId, userId),
              lt(
                cartMerges.createdAt,
                new Date(Date.now() - CART_MERGE_TOKEN_TTL_MS)
              )
            )
          ),
        ...statements,
      ]);
    } catch (error) {
      if (isDuplicateCartMergeError(error)) {
        return { duplicate: true, success: true };
      }
      throw error;
    }

    return { success: true };
  });
