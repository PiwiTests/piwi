PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_run_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` integer,
	`requester_id` integer NOT NULL,
	`target_id` integer,
	`claim_features` text,
	`environment_id` integer,
	`kind` text NOT NULL,
	`tests` text NOT NULL,
	`options` text NOT NULL,
	`source` text NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`outcome` text,
	`detail` text,
	`run_id` integer,
	`run_token_digest` text,
	`run_token_expires_at` integer,
	`stop_requested_at` integer,
	`expires_at` integer NOT NULL,
	`claimed_at` integer,
	`answered_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requester_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_id`) REFERENCES `run_targets`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_run_requests`("id", "project_id", "requester_id", "target_id", "claim_features", "environment_id", "kind", "tests", "options", "source", "state", "outcome", "detail", "run_id", "run_token_digest", "run_token_expires_at", "stop_requested_at", "expires_at", "claimed_at", "answered_at", "created_at", "updated_at") SELECT "id", "project_id", "requester_id", "target_id", "claim_features", "environment_id", "kind", "tests", "options", "source", "state", "outcome", "detail", "run_id", "run_token_digest", "run_token_expires_at", "stop_requested_at", "expires_at", "claimed_at", "answered_at", "created_at", "updated_at" FROM `run_requests`;--> statement-breakpoint
DROP TABLE `run_requests`;--> statement-breakpoint
ALTER TABLE `__new_run_requests` RENAME TO `run_requests`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_run_requests_requester` ON `run_requests` (`requester_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_run_requests_target` ON `run_requests` (`target_id`);--> statement-breakpoint
CREATE INDEX `idx_run_requests_project` ON `run_requests` (`project_id`);--> statement-breakpoint
CREATE INDEX `idx_run_requests_state` ON `run_requests` (`state`,`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_run_requests_run` ON `run_requests` (`run_id`);--> statement-breakpoint
CREATE INDEX `idx_run_requests_environment` ON `run_requests` (`environment_id`);--> statement-breakpoint
CREATE INDEX `idx_run_requests_run_token` ON `run_requests` (`run_token_digest`);