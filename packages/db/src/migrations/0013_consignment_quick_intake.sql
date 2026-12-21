CREATE TABLE `consignment_items` (
	`brand` text,
	`category` text,
	`commission_percent` real,
	`condition` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`created_by` text,
	`description` text,
	`id` text PRIMARY KEY NOT NULL,
	`in_store_sale_at` integer,
	`in_store_sale_by` text,
	`in_store_sale_note` text,
	`in_store_sale_price` real,
	`intake_submission_id` text,
	`listed_at` integer,
	`listing_price` real,
	`notes` text,
	`ownership_mode` text DEFAULT 'consignment' NOT NULL,
	`payout_timing` text,
	`photos` text DEFAULT '[]' NOT NULL,
	`product_id` text,
	`seller_email` text,
	`seller_name` text NOT NULL,
	`seller_phone` text,
	`size` text,
	`sold_order_id` text,
	`status` text DEFAULT 'terms_pending' NOT NULL,
	`terms_agreed_at` integer,
	`terms_agreed_by` text,
	`terms_snapshot` text,
	`terms_status` text DEFAULT 'unset' NOT NULL,
	`title` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`in_store_sale_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`intake_submission_id`) REFERENCES `intake_submissions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`sold_order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`terms_agreed_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `consignment_items_product_idx` ON `consignment_items` (`product_id`);--> statement-breakpoint
CREATE INDEX `consignment_items_intake_idx` ON `consignment_items` (`intake_submission_id`);--> statement-breakpoint
CREATE INDEX `consignment_items_status_idx` ON `consignment_items` (`status`);--> statement-breakpoint
CREATE INDEX `consignment_items_ownership_idx` ON `consignment_items` (`ownership_mode`);--> statement-breakpoint
CREATE TABLE `consignment_settings` (
	`commission_percent` real,
	`id` text PRIMARY KEY NOT NULL,
	`payout_timing` text,
	`updated_at` integer NOT NULL,
	`updated_by` text,
	FOREIGN KEY (`updated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `consignment_terms_snapshots` (
	`agreed_at` integer NOT NULL,
	`agreed_by` text,
	`commission_percent` real NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`listing_price` real NOT NULL,
	`payout_timing` text NOT NULL,
	`seller_payout` real NOT NULL,
	`store_commission` real NOT NULL,
	FOREIGN KEY (`agreed_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`item_id`) REFERENCES `consignment_items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `consignment_terms_snapshots_item_idx` ON `consignment_terms_snapshots` (`item_id`);--> statement-breakpoint
CREATE TABLE `quick_intake_drafts` (
	`brand` text,
	`category` text,
	`condition` text,
	`consignment_item_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`created_by` text,
	`description` text,
	`id` text PRIMARY KEY NOT NULL,
	`intake_submission_id` text,
	`notes` text,
	`ownership_mode` text DEFAULT 'consignment' NOT NULL,
	`photos` text DEFAULT '[]' NOT NULL,
	`seller_email` text,
	`seller_name` text NOT NULL,
	`seller_phone` text,
	`size` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`title` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`consignment_item_id`) REFERENCES `consignment_items`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`intake_submission_id`) REFERENCES `intake_submissions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `quick_intake_drafts_intake_idx` ON `quick_intake_drafts` (`intake_submission_id`);--> statement-breakpoint
CREATE INDEX `quick_intake_drafts_status_idx` ON `quick_intake_drafts` (`status`);