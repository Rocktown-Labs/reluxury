CREATE TABLE `order_refunds` (
	`amount_cents` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`last_error` text,
	`order_id` text NOT NULL,
	`refund_key` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`stripe_refund_id` text,
	`stripe_status` text,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `order_refunds_order_idx` ON `order_refunds` (`order_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `order_refunds_order_refund_key_idx` ON `order_refunds` (`order_id`,`refund_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `order_refunds_stripe_refund_idx` ON `order_refunds` (`stripe_refund_id`);--> statement-breakpoint
INSERT INTO `order_refunds` (`id`, `order_id`, `refund_key`, `amount_cents`, `status`, `stripe_refund_id`, `stripe_status`, `created_at`, `updated_at`)
SELECT 'legacy-refund:' || `id`, `id`, 'legacy-refund', CAST(ROUND(`refunded_amount` * 100) AS integer), 'succeeded', `stripe_refund_id`, 'succeeded', `created_at`, `updated_at`
FROM `orders`
WHERE `refunded_amount` > 0 AND CAST(ROUND(`refunded_amount` * 100) AS integer) > 0;
