CREATE TABLE `whatsapp_link_code` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`user_id` text NOT NULL,
	`membership_id` text NOT NULL,
	`role_at_mint` text NOT NULL,
	`phone` text NOT NULL,
	`code_hash` text NOT NULL,
	`sign_in_method` text,
	`failures` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`company_id`) REFERENCES `company`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `whatsapp_link_code_hash_idx` ON `whatsapp_link_code` (`code_hash`);--> statement-breakpoint
CREATE INDEX `whatsapp_link_code_user_idx` ON `whatsapp_link_code` (`company_id`,`user_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `mcp_grant` ADD `channel` text DEFAULT 'client' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_grant` ADD `phone` text;--> statement-breakpoint
CREATE INDEX `mcp_grant_phone_idx` ON `mcp_grant` (`phone`);