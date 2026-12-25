-- The bytes of the pooled trace resources by project and UTC day of storage (whole days since 1970-01-01), which
-- Settings → Storage reads instead of the pool's rows. `+` keeps SQLite off the index on (project_id, name), which
-- would read the table in random order. A delete only updates: the row of a deleted project may already be gone. Every
-- statement can run again on a database that already ran it.
INSERT INTO `trace_resource_days` (`project_id`, `day`, `bytes`)
SELECT `project_id`, `created_at` / 86400, sum(`size`) FROM `trace_resources` WHERE true GROUP BY +`project_id`, `created_at` / 86400
ON CONFLICT (`project_id`, `day`) DO NOTHING;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `trace_resource_days_insert` AFTER INSERT ON `trace_resources` BEGIN
  INSERT INTO `trace_resource_days` (`project_id`, `day`, `bytes`) VALUES (NEW.`project_id`, NEW.`created_at` / 86400, NEW.`size`)
    ON CONFLICT (`project_id`, `day`) DO UPDATE SET `bytes` = `bytes` + excluded.`bytes`;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `trace_resource_days_delete` AFTER DELETE ON `trace_resources` BEGIN
  UPDATE `trace_resource_days` SET `bytes` = `bytes` - OLD.`size` WHERE `project_id` = OLD.`project_id` AND `day` = OLD.`created_at` / 86400;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `trace_resource_days_update` AFTER UPDATE OF `project_id`, `size`, `created_at` ON `trace_resources` BEGIN
  UPDATE `trace_resource_days` SET `bytes` = `bytes` - OLD.`size` WHERE `project_id` = OLD.`project_id` AND `day` = OLD.`created_at` / 86400;
  INSERT INTO `trace_resource_days` (`project_id`, `day`, `bytes`) VALUES (NEW.`project_id`, NEW.`created_at` / 86400, NEW.`size`)
    ON CONFLICT (`project_id`, `day`) DO UPDATE SET `bytes` = `bytes` + excluded.`bytes`;
END;
