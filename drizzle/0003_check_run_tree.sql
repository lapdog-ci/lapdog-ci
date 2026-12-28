ALTER TABLE `check_run` ADD `tree` text;--> statement-breakpoint
CREATE INDEX `check_run_tree_idx` ON `check_run` (`tree`);