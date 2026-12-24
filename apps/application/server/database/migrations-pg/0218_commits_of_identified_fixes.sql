-- A fix attempt whose run was deleted still identified the fix it verified.
UPDATE "failure_clusters" SET "fix_identified" = true
WHERE "fix_identified" = false AND "fix_verification" <> 'regressed'
  AND EXISTS (
    SELECT 1 FROM "handback_outcomes" o
    WHERE o."subject_type" = 'cluster' AND o."subject_id" = "failure_clusters"."id"
      AND o."kind" = 'fix-attempt' AND o."outcome" = 'verified' AND o."run_id" IS NULL
  );
--> statement-breakpoint
-- A commit is recorded as the fix only when something identified the fix.
UPDATE "failure_clusters" SET "fix_commit" = NULL
WHERE "fix_commit" IS NOT NULL AND "fix_identified" = false;
