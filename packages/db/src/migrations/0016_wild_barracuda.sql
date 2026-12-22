CREATE TABLE `mail_captures` (
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`dedupe_key` text,
	`error` text,
	`html` text NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`recipient` text NOT NULL,
	`status` text DEFAULT 'captured' NOT NULL,
	`subject` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `mail_captures_recipient_idx` ON `mail_captures` (`recipient`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `mail_captures_dedupe_idx` ON `mail_captures` (`dedupe_key`);--> statement-breakpoint
CREATE TABLE `owner_setup_tokens` (
	`consumed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`email` text NOT NULL,
	`expires_at` integer NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `owner_setup_tokens_token_hash_unique` ON `owner_setup_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `owner_setup_tokens_email_idx` ON `owner_setup_tokens` (`email`);
--> statement-breakpoint
UPDATE `user` SET `role` = 'customer', `banned` = 1, `ban_reason` = 'Legacy seeded demo admin disabled', `email_verified` = 0 WHERE lower(`email`) IN ('owner@reluxurydemo.com', 'reluxuryadmin@demo.com');
--> statement-breakpoint
DELETE FROM `session` WHERE `user_id` IN (SELECT `id` FROM `user` WHERE lower(`email`) IN ('owner@reluxurydemo.com', 'reluxuryadmin@demo.com'));
--> statement-breakpoint
DELETE FROM `staff_members` WHERE `user_id` IN (SELECT `id` FROM `user` WHERE lower(`email`) IN ('owner@reluxurydemo.com', 'reluxuryadmin@demo.com'));
--> statement-breakpoint
DELETE FROM `account` WHERE `provider_id` = 'credential' AND `user_id` IN (SELECT `id` FROM `user` WHERE lower(`email`) IN ('owner@reluxurydemo.com', 'reluxuryadmin@demo.com'));
