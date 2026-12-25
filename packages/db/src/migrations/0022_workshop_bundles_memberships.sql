CREATE TABLE `member_subscriptions` (
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`current_period_end` integer,
	`current_period_start` integer,
	`id` text PRIMARY KEY NOT NULL,
	`plan_id` text,
	`status` text DEFAULT 'incomplete' NOT NULL,
	`stripe_subscription_id` text NOT NULL,
	`user_id` text NOT NULL,
	FOREIGN KEY (`plan_id`) REFERENCES `membership_plans`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `member_subscriptions_stripe_subscription_id_unique` ON `member_subscriptions` (`stripe_subscription_id`);--> statement-breakpoint
CREATE INDEX `member_subscriptions_user_idx` ON `member_subscriptions` (`user_id`);--> statement-breakpoint
CREATE TABLE `membership_credit_ledger` (
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`delta` integer NOT NULL,
	`event_registration_id` text,
	`id` text PRIMARY KEY NOT NULL,
	`stripe_invoice_id` text,
	`subscription_id` text,
	`user_id` text NOT NULL,
	FOREIGN KEY (`event_registration_id`) REFERENCES `event_registrations`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`subscription_id`) REFERENCES `member_subscriptions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `membership_credit_ledger_user_idx` ON `membership_credit_ledger` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `membership_credit_ledger_invoice_idx` ON `membership_credit_ledger` (`stripe_invoice_id`);--> statement-breakpoint
CREATE TABLE `membership_plans` (
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`credits_per_month` integer NOT NULL,
	`featured` integer DEFAULT false NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`monthly_price_cents` integer NOT NULL,
	`name` text NOT NULL,
	`perks_json` text DEFAULT '[]' NOT NULL,
	`slug` text NOT NULL,
	`stripe_price_id` text,
	`stripe_product_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `membership_plans_slug_unique` ON `membership_plans` (`slug`);--> statement-breakpoint
CREATE TABLE `workshop_bundle_items` (
	`bundle_id` text NOT NULL,
	`event_id` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`bundle_id`) REFERENCES `workshop_bundles`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workshop_bundle_items_pk` ON `workshop_bundle_items` (`bundle_id`,`event_id`);--> statement-breakpoint
CREATE INDEX `workshop_bundle_items_event_idx` ON `workshop_bundle_items` (`event_id`);--> statement-breakpoint
CREATE TABLE `workshop_bundles` (
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`price` real NOT NULL,
	`slug` text NOT NULL,
	`title` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workshop_bundles_slug_unique` ON `workshop_bundles` (`slug`);--> statement-breakpoint
ALTER TABLE `orders` ADD `bundle_id` text;--> statement-breakpoint
CREATE TRIGGER prevent_negative_credits BEFORE INSERT ON membership_credit_ledger WHEN NEW.delta < 0 BEGIN SELECT RAISE(ABORT,'Not enough credits') WHERE (SELECT COALESCE(sum(delta),0) FROM membership_credit_ledger WHERE user_id=NEW.user_id) + NEW.delta < 0; END;
--> statement-breakpoint
INSERT OR IGNORE INTO `membership_plans` (`id`, `slug`, `name`, `monthly_price_cents`, `credits_per_month`, `perks_json`, `featured`, `is_active`)
VALUES
 ('plan-basic', 'basic', 'Basic', 7500, 2, '["fabric"]', 0, 1),
 ('plan-premium', 'premium', 'Premium', 12500, 4, '["fabric","priority"]', 1, 1);
