import type { createDb } from "@reluxury/db";
import type * as schema from "@reluxury/db/schema";
import type { BatchItem } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";

// Narrowed handle over the createDb() union (D1 vs in-memory test driver).
// Use requireDb() in new server code so fresh queries don't add to the
// repo's endemic db-union type noise.
export type AppDb = BaseSQLiteDatabase<
  "async",
  // oxlint-disable-next-line typescript/no-explicit-any
  any,
  typeof schema
>;

export function requireDb(db: ReturnType<typeof createDb>): AppDb {
  if (!db) {
    throw new Error("Database unavailable");
  }
  return db as AppDb;
}

/**
 * Runs a list of Drizzle statements as one transaction. AppDb does not surface
 * the driver-specific `batch` method in its type, but D1 and the in-memory
 * libSQL driver used by tests both implement it.
 */
export async function runBatch(
  db: AppDb,
  statements: readonly BatchItem<"sqlite">[]
): Promise<unknown[]> {
  if (statements.length === 0) {
    return [];
  }
  const batchDb = db as unknown as {
    batch: (items: readonly BatchItem<"sqlite">[]) => Promise<unknown[]>;
  };
  return (await batchDb.batch(statements)) ?? [];
}
