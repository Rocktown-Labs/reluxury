CREATE TABLE `email_otp_codes` (
	`attempts` integer DEFAULT 0 NOT NULL,
	`code_hash` text NOT NULL,
	`consumed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`email` text NOT NULL,
	`expires_at` integer NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`request_ip` text
);
--> statement-breakpoint
CREATE INDEX `email_otp_codes_email_idx` ON `email_otp_codes` (`email`,`created_at`);--> statement-breakpoint
CREATE INDEX `email_otp_codes_expires_idx` ON `email_otp_codes` (`expires_at`);--> statement-breakpoint
CREATE TABLE `email_otp_rate_limits` (
	`count` integer DEFAULT 0 NOT NULL,
	`key` text PRIMARY KEY NOT NULL,
	`window_started_at` integer NOT NULL
);
--> statement-breakpoint
DROP TABLE `owner_setup_tokens`;