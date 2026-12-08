CREATE TABLE `test_runs_case_steps` (
	`execution_id` integer PRIMARY KEY NOT NULL,
	`steps` blob NOT NULL,
	FOREIGN KEY (`execution_id`) REFERENCES `test_runs_cases`(`id`) ON UPDATE no action ON DELETE cascade
);
