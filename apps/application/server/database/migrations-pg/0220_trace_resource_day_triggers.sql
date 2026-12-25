-- The bytes of the pooled trace resources by project and UTC day of storage (whole days since 1970-01-01), which
-- Settings → Storage reads instead of the pool's rows. One statement adds its rows' bytes at once and takes its days in
-- their order, so two statements never each hold a day the other waits for. A delete only updates: the row of a deleted
-- project may already be gone. Every statement can run again on a database that already ran it.
INSERT INTO "trace_resource_days" ("project_id", "day", "bytes")
SELECT "project_id", floor(extract(epoch FROM "created_at") / 86400)::int, sum("size") FROM "trace_resources" GROUP BY 1, 2
ON CONFLICT ("project_id", "day") DO NOTHING;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "trace_resource_days_count"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM 1 FROM "trace_resource_days" AS "days"
      WHERE ("days"."project_id", "days"."day") IN (SELECT "project_id", floor(extract(epoch FROM "created_at") / 86400)::int FROM old_rows)
      ORDER BY "days"."project_id", "days"."day" FOR UPDATE;
    UPDATE "trace_resource_days" AS "days" SET "bytes" = "days"."bytes" - "gone"."bytes"
      FROM (SELECT "project_id", floor(extract(epoch FROM "created_at") / 86400)::int AS "day", sum("size") AS "bytes" FROM old_rows GROUP BY 1, 2) AS "gone"
      WHERE "days"."project_id" = "gone"."project_id" AND "days"."day" = "gone"."day";
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO "trace_resource_days" ("project_id", "day", "bytes")
      SELECT "project_id", floor(extract(epoch FROM "created_at") / 86400)::int, sum("bytes") FROM (
        SELECT "project_id", "created_at", -"size"::bigint AS "bytes" FROM old_rows
        UNION ALL SELECT "project_id", "created_at", "size" FROM new_rows
      ) AS "moved" GROUP BY 1, 2 ORDER BY 1, 2
      ON CONFLICT ("project_id", "day") DO UPDATE SET "bytes" = "trace_resource_days"."bytes" + excluded."bytes";
  ELSE
    INSERT INTO "trace_resource_days" ("project_id", "day", "bytes")
      SELECT "project_id", floor(extract(epoch FROM "created_at") / 86400)::int, sum("size") FROM new_rows GROUP BY 1, 2 ORDER BY 1, 2
      ON CONFLICT ("project_id", "day") DO UPDATE SET "bytes" = "trace_resource_days"."bytes" + excluded."bytes";
  END IF;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "trace_resource_days_insert" AFTER INSERT ON "trace_resources" REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION "trace_resource_days_count"();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "trace_resource_days_update" AFTER UPDATE ON "trace_resources" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION "trace_resource_days_count"();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "trace_resource_days_delete" AFTER DELETE ON "trace_resources" REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION "trace_resource_days_count"();
