CREATE TABLE `report_drafts` (
	`thread_id` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL,
	`report` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `run_contexts` (
	`run_id` text PRIMARY KEY NOT NULL,
	`manifest` text,
	`prompt` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `user_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`args` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL
);
