-- A cluster that failed again names the commit of its fix only when a verified diagnosis, a verified fix attempt or a
-- merged auto-heal pull request identified it.
UPDATE "failure_clusters" SET "fix_commit" = NULL
WHERE "fix_verification" = 'regressed' AND "fix_commit" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "handback_outcomes" o
    WHERE o."subject_type" = 'cluster' AND o."subject_id" = "failure_clusters"."id"
      AND o."kind" IN ('diagnosis', 'fix-attempt') AND o."outcome" = 'verified'
  )
  AND NOT EXISTS (
    SELECT 1 FROM "heal_actions" h
    WHERE h."project_id" = "failure_clusters"."project_id" AND h."status" = 'merged'
      AND h."payload" @> jsonb_build_object('edits', jsonb_build_array(jsonb_build_object('clusterId', "failure_clusters"."id")))
  );
