CREATE TABLE `mcp_call` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`user_id` text,
	`grant_id` text,
	`tool` text NOT NULL,
	`path` text,
	`kind` text,
	`input_hash` text,
	`ip` text,
	`user_agent` text,
	`outcome` text NOT NULL,
	`ms` integer DEFAULT 0 NOT NULL,
	`result_bytes` integer DEFAULT 0 NOT NULL,
	`at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `company`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`grant_id`) REFERENCES `mcp_grant`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `mcp_call_company_at_idx` ON `mcp_call` (`company_id`,`at`);--> statement-breakpoint
CREATE INDEX `mcp_call_company_user_at_idx` ON `mcp_call` (`company_id`,`user_id`,`at`);--> statement-breakpoint
CREATE INDEX `mcp_call_grant_at_idx` ON `mcp_call` (`grant_id`,`at`);--> statement-breakpoint
CREATE TABLE `mcp_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`user_id` text,
	`membership_id` text NOT NULL,
	`role_at_mint` text NOT NULL,
	`token_hash` text,
	`label` text DEFAULT '' NOT NULL,
	`sign_in_method` text,
	`created_by` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`expires_at` integer,
	`revoked_at` integer,
	`revoked_reason` text,
	`last_used_at` integer,
	`channel` text DEFAULT 'client' NOT NULL,
	`phone` text,
	`wa_account` text,
	FOREIGN KEY (`company_id`) REFERENCES `company`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_grant_token_hash_unique` ON `mcp_grant` (`token_hash`);--> statement-breakpoint
CREATE INDEX `mcp_grant_company_user_idx` ON `mcp_grant` (`company_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `mcp_grant_phone_idx` ON `mcp_grant` (`phone`);--> statement-breakpoint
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
CREATE INDEX `whatsapp_link_code_user_idx` ON `whatsapp_link_code` (`company_id`,`user_id`,`created_at`);