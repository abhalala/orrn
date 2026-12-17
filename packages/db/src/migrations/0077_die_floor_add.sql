CREATE TABLE `die_floor_add` (
	`die_instance_id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`server_seq` integer DEFAULT 0 NOT NULL,
	`press_run_id` text NOT NULL,
	`marked_no` text,
	`took_placeholder` integer DEFAULT false NOT NULL,
	`added_by` text,
	`added_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`checked_by` text,
	`checked_at` integer,
	FOREIGN KEY (`die_instance_id`) REFERENCES `die_instance`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`company_id`) REFERENCES `company`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`added_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`checked_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `die_floor_add_to_check_idx` ON `die_floor_add` (`company_id`,`added_at`) WHERE "die_floor_add"."checked_at" is null;--> statement-breakpoint
CREATE INDEX `die_floor_add_company_run_idx` ON `die_floor_add` (`company_id`,`press_run_id`);