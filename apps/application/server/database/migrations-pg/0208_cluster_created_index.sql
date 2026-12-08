DROP INDEX "idx_test_runs_cases_failure_cluster_id";--> statement-breakpoint
CREATE INDEX "idx_test_runs_cases_cluster_created" ON "test_runs_cases" USING btree ("failure_cluster_id","created_at");