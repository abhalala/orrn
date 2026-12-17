CREATE TABLE `phone_otp` (
	`id` text PRIMARY KEY NOT NULL,
	`purpose` text NOT NULL,
	`phone` text NOT NULL,
	`user_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `phone_otp_phone_idx` ON `phone_otp` (`phone`,`purpose`,`created_at`);--> statement-breakpoint
CREATE INDEX `phone_otp_user_idx` ON `phone_otp` (`user_id`,`purpose`,`created_at`);--> statement-breakpoint
CREATE INDEX `phone_otp_created_idx` ON `phone_otp` (`created_at`);--> statement-breakpoint
CREATE TABLE `user_phone` (
	`user_id` text PRIMARY KEY NOT NULL,
	`phone` text NOT NULL,
	`verified_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_phone_phone_unique` ON `user_phone` (`phone`);--> statement-breakpoint
ALTER TABLE `membership` ADD `phone` text;--> statement-breakpoint
CREATE UNIQUE INDEX `membership_company_phone_unique` ON `membership` (`company_id`,`phone`);