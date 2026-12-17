ALTER TABLE `die` ADD `wall_hundredth_mm` integer;--> statement-breakpoint
ALTER TABLE `die` ADD `range_declared` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `die_band` ADD `wall_hundredth_mm` integer;--> statement-breakpoint
-- Only ranges orrn made up stop counting as stated: a die a bundle import created and nobody has saved
-- since (its range is the packed bundles' own weights), and the 1 to 500000 stand-in. The figures stay.
UPDATE `die` SET `range_declared` = 0
WHERE (
  `name` IN ('LEGACY · ' || `series` || ' / ' || `section_code`, 'LEGACY · ' || `section_code`)
  AND `notes` = 'Auto-created from a bulk bundle import. Review the weight range and add dimensions before producing new receipts against this die.'
  AND `updated_at` = `created_at`
) OR (`weight_min_g` = 1 AND `weight_max_g` = 500000);
