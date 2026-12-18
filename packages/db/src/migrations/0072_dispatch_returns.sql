CREATE TABLE `dispatch_return` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`server_seq` integer DEFAULT 0 NOT NULL,
	`dispatch_id` text NOT NULL,
	`returned_on` text NOT NULL,
	`reason` text NOT NULL,
	`bundles` integer NOT NULL,
	`weight_g` integer NOT NULL,
	`created_by` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`undone_at` integer,
	`undone_by` text,
	`undo_reason` text,
	FOREIGN KEY (`company_id`) REFERENCES `company`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`dispatch_id`) REFERENCES `dispatch`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`undone_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `dispatch_return_company_dispatch_idx` ON `dispatch_return` (`company_id`,`dispatch_id`);--> statement-breakpoint
CREATE INDEX `dispatch_return_company_server_seq_idx` ON `dispatch_return` (`company_id`,`server_seq`);--> statement-breakpoint
ALTER TABLE `dispatch_item` ADD `return_id` text;--> statement-breakpoint
CREATE INDEX `dispatch_item_company_bundle_idx` ON `dispatch_item` (`company_id`,`bundle_id`);