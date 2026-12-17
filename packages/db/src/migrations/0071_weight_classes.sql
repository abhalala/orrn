ALTER TABLE `die` ADD `wall_hundredth_mm` integer;--> statement-breakpoint
ALTER TABLE `die` ADD `range_declared` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `die_band` ADD `wall_hundredth_mm` integer;