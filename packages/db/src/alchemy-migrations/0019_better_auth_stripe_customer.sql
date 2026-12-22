ALTER TABLE `user` ADD `stripe_customer_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `user_stripe_customer_id_unique` ON `user` (`stripe_customer_id`);