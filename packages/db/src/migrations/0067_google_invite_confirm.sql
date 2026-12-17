-- A different Google account that opened an invite waits here for an admin to confirm (invite.confirmEmail). Additive.
ALTER TABLE `invite` ADD `claim_email` text;--> statement-breakpoint
ALTER TABLE `invite` ADD `claim_at` integer;--> statement-breakpoint
ALTER TABLE `invite` ADD `claim_confirmed_at` integer;
