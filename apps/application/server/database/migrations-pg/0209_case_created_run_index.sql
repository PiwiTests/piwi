DROP INDEX "idx_test_runs_cases_case_created";--> statement-breakpoint
CREATE INDEX "idx_test_runs_cases_case_created" ON "test_runs_cases" USING btree ("test_case_id","created_at","test_run_id");