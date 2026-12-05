ALTER TABLE "report_schedules" ADD COLUMN "pending_run_at" timestamp;--> statement-breakpoint
ALTER TABLE "report_schedules" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "report_schedules" ADD COLUMN "last_error_at" timestamp;