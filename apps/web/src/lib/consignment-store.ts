import { consignmentItems, products } from "@reluxury/db/schema";
import { eq, sql } from "drizzle-orm";

import { canSellConsignmentOnline } from "@/lib/consignment";
import type { AppDb } from "@/lib/db";

/**
 * Storefront visibility predicate: products linked to a consignment record are
 * only shown online while that record is listed and (for consignment) has
 * agreed terms. In-store sales move the record out of "listed", so the product
 * disappears from the storefront immediately even without a POS.
 */
export const consignmentOnlineFilter = sql`not exists (select 1 from ${consignmentItems} where ${consignmentItems.productId} = ${products.id} and (${consignmentItems.status} <> 'listed' or (${consignmentItems.ownershipMode} = 'consignment' and (${consignmentItems.termsStatus} <> 'agreed' or ${consignmentItems.commissionPercent} is null or ${consignmentItems.commissionPercent} < 0 or ${consignmentItems.commissionPercent} > 100 or ${consignmentItems.payoutTiming} is null or trim(${consignmentItems.payoutTiming}) = ''))))`;

type LinkedConsignmentItem = typeof consignmentItems.$inferSelect;

/** Human-readable reason a linked consignment item blocks an online sale. */
export function consignmentSaleBlockForItem(
  item: LinkedConsignmentItem
): string | null {
  if (canSellConsignmentOnline(item)) {
    return null;
  }
  if (item.status === "sold_in_store") {
    return "This item was sold in store and is no longer available online";
  }
  if (item.status === "sold_online") {
    return "This item has already been sold";
  }
  if (item.status === "withdrawn" || item.status === "returned") {
    return "This item is no longer available online";
  }
  if (
    item.ownershipMode === "consignment" &&
    (item.termsStatus !== "agreed" ||
      item.commissionPercent === null ||
      item.payoutTiming === null ||
      item.payoutTiming.trim() === "")
  ) {
    return "Consignment terms must be agreed before this item can be sold";
  }
  return "This item is not available for online purchase";
}

export function getConsignmentSaleBlock(
  db: AppDb,
  productId: string
): Promise<string | null> {
  return db.query.consignmentItems
    .findMany({ where: eq(consignmentItems.productId, productId) })
    .then((linked) => {
      for (const item of linked) {
        const block = consignmentSaleBlockForItem(item);
        if (block) {
          return block;
        }
      }
      return null;
    });
}
