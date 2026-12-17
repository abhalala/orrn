CREATE TABLE `die_party_return` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`server_seq` integer DEFAULT 0 NOT NULL,
	`die_instance_id` text NOT NULL,
	`customer_id` text NOT NULL,
	`returned_at` integer NOT NULL,
	`from_status` text NOT NULL,
	`note` text,
	`back_at` integer,
	`back_note` text,
	`created_by` text,
	`back_by` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `company`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`die_instance_id`) REFERENCES `die_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`customer_id`) REFERENCES `customer`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`back_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `die_party_return_open_unique` ON `die_party_return` (`die_instance_id`) WHERE "die_party_return"."back_at" is null;--> statement-breakpoint
CREATE INDEX `die_party_return_company_instance_idx` ON `die_party_return` (`company_id`,`die_instance_id`,`returned_at`);--> statement-breakpoint
CREATE INDEX `die_party_return_company_server_seq_idx` ON `die_party_return` (`company_id`,`server_seq`);--> statement-breakpoint
ALTER TABLE `die_instance` ADD `die_size_id` text;--> statement-breakpoint
ALTER TABLE `die_instance` ADD `die_plate` integer;--> statement-breakpoint
CREATE INDEX `die_instance_company_bolster_idx` ON `die_instance` (`company_id`,lower(trim("bolster"))) WHERE "die_instance"."bolster" is not null;--> statement-breakpoint
ALTER TABLE `die` ADD `owner_unknown` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `die_instance` ADD `owner_unknown` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `die_instance_company_code_norm_idx` ON `die_instance` (`company_id`,upper(trim("code")));
