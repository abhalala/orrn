CREATE UNIQUE INDEX `bundle_company_live_serial_unique` ON `bundle` (`company_id`,`serial`) WHERE "bundle"."historical" = 0;--> statement-breakpoint
CREATE INDEX `bundle_company_serial_idx` ON `bundle` (`company_id`,`serial`);--> statement-breakpoint
DROP INDEX `bundle_company_serial_unique`;
