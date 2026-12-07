CREATE TABLE "test_runs_case_steps" (
	"execution_id" integer PRIMARY KEY NOT NULL,
	"steps" "bytea" NOT NULL
);
--> statement-breakpoint
ALTER TABLE "test_runs_case_steps" ADD CONSTRAINT "test_runs_case_steps_execution_id_test_runs_cases_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."test_runs_cases"("id") ON DELETE cascade ON UPDATE no action;