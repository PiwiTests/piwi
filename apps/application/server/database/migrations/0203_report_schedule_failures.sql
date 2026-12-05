ALTER TABLE `report_schedules` ADD `pending_run_at` integer;--> statement-breakpoint
ALTER TABLE `report_schedules` ADD `last_error` text;--> statement-breakpoint
ALTER TABLE `report_schedules` ADD `last_error_at` integer;