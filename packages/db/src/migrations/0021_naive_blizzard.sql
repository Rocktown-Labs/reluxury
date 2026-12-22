-- Snapshot per-variant totals once so replaying this migration after a
-- partial failure always assigns absolute totals instead of re-summing an
-- already-merged survivor row.
CREATE TABLE IF NOT EXISTS `__cart_item_totals_0021` AS
SELECT
  `user_id`,
  `product_id`,
  coalesce(`size`, '') AS `size_key`,
  sum(`quantity`) AS `quantity`
FROM `cart_items`
GROUP BY `user_id`, `product_id`, coalesce(`size`, '');
--> statement-breakpoint
UPDATE `cart_items`
SET `quantity` = (
  SELECT totals.`quantity` FROM `__cart_item_totals_0021` AS totals
  WHERE totals.`user_id` = `cart_items`.`user_id`
    AND totals.`product_id` = `cart_items`.`product_id`
    AND totals.`size_key` = coalesce(`cart_items`.`size`, '')
)
WHERE `id` IN (
  SELECT `id` FROM (
    SELECT
      `id`,
      row_number() OVER (
        PARTITION BY `user_id`, `product_id`, coalesce(`size`, '')
        ORDER BY `updated_at` DESC, `id` DESC
      ) AS row_number
    FROM `cart_items`
  )
  WHERE `row_number` = 1
);
--> statement-breakpoint
DELETE FROM `cart_items`
WHERE `id` NOT IN (
  SELECT `id` FROM (
    SELECT
      `id`,
      row_number() OVER (
        PARTITION BY `user_id`, `product_id`, coalesce(`size`, '')
        ORDER BY `updated_at` DESC, `id` DESC
      ) AS row_number
    FROM `cart_items`
  )
  WHERE `row_number` = 1
);
--> statement-breakpoint
DROP TABLE IF EXISTS `__cart_item_totals_0021`;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `cart_items_user_product_size_unique` ON `cart_items` (`user_id`,`product_id`,coalesce(`size`, ''));
