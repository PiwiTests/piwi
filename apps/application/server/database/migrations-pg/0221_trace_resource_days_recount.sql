-- Counts the pooled trace resources by project and UTC day again, while no other session writes any: a server of
-- another version may store resources between the first count and the triggers, which count only what follows them.
-- Every statement can run again on a database that already ran it.
LOCK TABLE "trace_resources" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
DELETE FROM "trace_resource_days";
--> statement-breakpoint
INSERT INTO "trace_resource_days" ("project_id", "day", "bytes")
SELECT "project_id", floor(extract(epoch FROM "created_at") / 86400)::int, sum("size") FROM "trace_resources" GROUP BY 1, 2
ON CONFLICT ("project_id", "day") DO UPDATE SET "bytes" = excluded."bytes";
