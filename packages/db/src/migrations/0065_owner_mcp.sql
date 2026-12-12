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
	`user_id` text NOT NULL,
	`membership_id` text NOT NULL,
	`role_at_mint` text NOT NULL,
	`token_hash` text NOT NULL,
	`label` text DEFAULT '' NOT NULL,
	`sign_in_method` text,
	`created_by` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`revoked_reason` text,
	`last_used_at` integer,
	FOREIGN KEY (`company_id`) REFERENCES `company`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_grant_token_hash_unique` ON `mcp_grant` (`token_hash`);--> statement-breakpoint
CREATE INDEX `mcp_grant_company_user_idx` ON `mcp_grant` (`company_id`,`user_id`);