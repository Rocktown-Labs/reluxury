CREATE TABLE `connect_payouts` (
	`amount_cents` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`commission_amount_cents` integer DEFAULT 0 NOT NULL,
	`consignment_item_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`currency` text DEFAULT 'usd' NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`idempotency_key` text NOT NULL,
	`last_error` text,
	`order_id` text,
	`original_amount_cents` integer NOT NULL,
	`original_commission_cents` integer DEFAULT 0 NOT NULL,
	`paid_at` integer,
	`refunded_cents` integer DEFAULT 0 NOT NULL,
	`sale_amount_cents` integer NOT NULL,
	`seller_email` text,
	`seller_id` text,
	`seller_name` text NOT NULL,
	`source` text NOT NULL,
	`source_key` text NOT NULL,
	`status` text DEFAULT 'blocked' NOT NULL,
	`status_reason` text,
	`stripe_transfer_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`consignment_item_id`) REFERENCES `consignment_items`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`seller_id`) REFERENCES `connect_sellers`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connect_payouts_source_key_idx` ON `connect_payouts` (`source_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `connect_payouts_idempotency_key_idx` ON `connect_payouts` (`idempotency_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `connect_payouts_stripe_transfer_idx` ON `connect_payouts` (`stripe_transfer_id`);--> statement-breakpoint
CREATE INDEX `connect_payouts_seller_email_idx` ON `connect_payouts` (`seller_email`);--> statement-breakpoint
CREATE INDEX `connect_payouts_order_idx` ON `connect_payouts` (`order_id`);--> statement-breakpoint
CREATE INDEX `connect_payouts_status_idx` ON `connect_payouts` (`status`);--> statement-breakpoint
CREATE TABLE `connect_sellers` (
	`charges_enabled` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`details_submitted` integer DEFAULT false NOT NULL,
	`disabled_reason` text,
	`email` text NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`last_synced_at` integer,
	`name` text NOT NULL,
	`onboarding_status` text DEFAULT 'not_started' NOT NULL,
	`payouts_enabled` integer DEFAULT false NOT NULL,
	`requirements_due` text DEFAULT '[]' NOT NULL,
	`stripe_account_id` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connect_sellers_email_idx` ON `connect_sellers` (`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `connect_sellers_stripe_account_idx` ON `connect_sellers` (`stripe_account_id`);--> statement-breakpoint
CREATE INDEX `connect_sellers_status_idx` ON `connect_sellers` (`onboarding_status`);