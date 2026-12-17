CREATE TABLE `user_pin` (
	`user_id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`username` text NOT NULL,
	`pin_hash` text NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`wrong_total` integer DEFAULT 0 NOT NULL,
	`set_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_pin_username_unique` ON `user_pin` (`username`);