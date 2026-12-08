CREATE TABLE "analytics_daily_error_types" (
	"id" serial PRIMARY KEY NOT NULL,
	"project_id" integer NOT NULL,
	"day" text NOT NULL,
	"environment" text DEFAULT '' NOT NULL,
	"branch" text DEFAULT '' NOT NULL,
	"full_run" integer NOT NULL,
	"origin" text DEFAULT '' NOT NULL,
	"error_type" text DEFAULT '' NOT NULL,
	"part" text NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"computed_at" timestamp NOT NULL
);
--> statement-breakpoint
DROP INDEX "idx_analytics_daily_rollups_cell";--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "origin" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "p95_test_duration_sum_ms" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "p95_runs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "fixme_tests" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "expected_fail_tests" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "timed_out_tests" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "retry_ms" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "incident_runs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "run_error_runs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" ADD COLUMN "detail_runs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "target_states" jsonb;--> statement-breakpoint
ALTER TABLE "report_schedules" ADD COLUMN "pending_run_at" timestamp;--> statement-breakpoint
ALTER TABLE "report_schedules" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "report_schedules" ADD COLUMN "last_error_at" timestamp;--> statement-breakpoint
ALTER TABLE "report_snapshots" ADD COLUMN "summary" jsonb;--> statement-breakpoint
ALTER TABLE "report_snapshots" ADD COLUMN "view_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "test_runs" ADD COLUMN "p95_test_duration" integer;--> statement-breakpoint
ALTER TABLE "analytics_daily_error_types" ADD CONSTRAINT "analytics_daily_error_types_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_analytics_daily_error_types_cell" ON "analytics_daily_error_types" USING btree ("project_id","day","environment","branch","full_run","origin","error_type","part");--> statement-breakpoint
CREATE INDEX "idx_analytics_daily_error_types_project_day" ON "analytics_daily_error_types" USING btree ("project_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_analytics_daily_rollups_cell" ON "analytics_daily_rollups" USING btree ("project_id","day","environment","branch","full_run","origin","part");--> statement-breakpoint
ALTER TABLE "analytics_daily_rollups" DROP COLUMN "avg_test_duration_sum_ms";