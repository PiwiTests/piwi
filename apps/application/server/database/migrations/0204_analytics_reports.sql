CREATE TABLE `analytics_daily_error_types` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL,
	`day` text NOT NULL,
	`environment` text DEFAULT '' NOT NULL,
	`branch` text DEFAULT '' NOT NULL,
	`full_run` integer NOT NULL,
	`origin` text DEFAULT '' NOT NULL,
	`error_type` text DEFAULT '' NOT NULL,
	`part` text NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`computed_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_analytics_daily_error_types_cell` ON `analytics_daily_error_types` (`project_id`,`day`,`environment`,`branch`,`full_run`,`origin`,`error_type`,`part`);--> statement-breakpoint
CREATE INDEX `idx_analytics_daily_error_types_project_day` ON `analytics_daily_error_types` (`project_id`,`day`);--> statement-breakpoint
DROP INDEX `idx_analytics_daily_rollups_cell`;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `origin` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `p95_test_duration_sum_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `p95_runs` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `fixme_tests` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `expected_fail_tests` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `timed_out_tests` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `retry_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `incident_runs` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `run_error_runs` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` ADD `detail_runs` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_analytics_daily_rollups_cell` ON `analytics_daily_rollups` (`project_id`,`day`,`environment`,`branch`,`full_run`,`origin`,`part`);--> statement-breakpoint
ALTER TABLE `analytics_daily_rollups` DROP COLUMN `avg_test_duration_sum_ms`;--> statement-breakpoint
ALTER TABLE `projects` ADD `target_states` text;--> statement-breakpoint
ALTER TABLE `report_schedules` ADD `pending_run_at` integer;--> statement-breakpoint
ALTER TABLE `report_schedules` ADD `last_error` text;--> statement-breakpoint
ALTER TABLE `report_schedules` ADD `last_error_at` integer;--> statement-breakpoint
ALTER TABLE `report_snapshots` ADD `summary` text;--> statement-breakpoint
ALTER TABLE `report_snapshots` ADD `view_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `test_runs` ADD `p95_test_duration` integer;