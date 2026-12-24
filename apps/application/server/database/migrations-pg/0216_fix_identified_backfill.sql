-- What identified the fixes recorded so far: a verified diagnosis, a fix attempt verified in the run the fix landed in,
-- or a merged auto-heal pull request. A cluster that failed again keeps its commit only when something did.
UPDATE "failure_clusters" SET "fix_identified" = CASE
  WHEN "fix_verification" = 'diagnosis-verified' THEN true
  WHEN "fix_verification" = 'regressed' THEN "fix_commit" IS NOT NULL
  WHEN EXISTS (
    SELECT 1 FROM "handback_outcomes" o
    WHERE o."subject_type" = 'cluster' AND o."subject_id" = "failure_clusters"."id"
      AND o."kind" = 'fix-attempt' AND o."outcome" = 'verified' AND o."run_id" = "failure_clusters"."fix_landed_run_id"
  ) THEN true
  WHEN EXISTS (
    SELECT 1 FROM "heal_actions" h
    WHERE h."project_id" = "failure_clusters"."project_id" AND h."status" = 'merged'
      AND h."payload" @> jsonb_build_object('edits', jsonb_build_array(jsonb_build_object('clusterId', "failure_clusters"."id")))
  ) THEN true
  ELSE false
END
WHERE "fix_landed_run_id" IS NOT NULL;
