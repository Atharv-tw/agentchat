CREATE TABLE `delegations` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`parent_run_id` text,
	`root_run_id` text,
	`parent_agent_id` text,
	`parent_thread_id` text NOT NULL,
	`child_agent_id` text NOT NULL,
	`origin_user_id` text NOT NULL,
	`depth` integer NOT NULL,
	`title` text NOT NULL,
	`brief` text NOT NULL,
	`shared` text DEFAULT '[]' NOT NULL,
	`plan_task_id` text,
	`idempotency_key` text NOT NULL,
	`child_run_id` text,
	`thread_id` text,
	`findings` text,
	`error` text,
	`tokens` integer DEFAULT 0 NOT NULL,
	`notify` integer DEFAULT false NOT NULL,
	`decided_by` text,
	`created_at` integer NOT NULL,
	`deadline_at` integer,
	`ended_at` integer,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`child_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delegations_idempotency_key_unique` ON `delegations` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `delegations_parent` ON `delegations` (`parent_run_id`);--> statement-breakpoint
CREATE INDEX `delegations_root` ON `delegations` (`root_run_id`);--> statement-breakpoint
CREATE TABLE `doc_comments` (
	`id` text PRIMARY KEY NOT NULL,
	`doc_id` text NOT NULL,
	`version` integer NOT NULL,
	`anchor` text DEFAULT '' NOT NULL,
	`body` text NOT NULL,
	`author_kind` text NOT NULL,
	`author_id` text,
	`status` text NOT NULL,
	`addressed_in` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `doc_versions` (
	`doc_id` text NOT NULL,
	`version` integer NOT NULL,
	`body` text NOT NULL,
	`change_summary` text DEFAULT '' NOT NULL,
	`author_kind` text NOT NULL,
	`author_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`doc_id`, `version`),
	FOREIGN KEY (`doc_id`) REFERENCES `docs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `docs` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`current_version` integer NOT NULL,
	`accepted_version` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `ledger_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`type` text NOT NULL,
	`title` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`status` text NOT NULL,
	`assignee_id` text,
	`agent_id` text,
	`plan_task_id` text,
	`source_message_ids` text DEFAULT '[]' NOT NULL,
	`proposed_by` text NOT NULL,
	`decided_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ledger_thread` ON `ledger_entries` (`thread_id`,`status`);--> statement-breakpoint
CREATE TABLE `summaries` (
	`thread_id` text NOT NULL,
	`chapter` integer NOT NULL,
	`body` text NOT NULL,
	`upto_seq` integer NOT NULL,
	`closed` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`thread_id`, `chapter`),
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `agents` ADD `accepts_assignments` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `skills` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `system` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `purpose` text DEFAULT 'reply' NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `parent_run_id` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `root_run_id` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `depth` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `delegation_id` text;--> statement-breakpoint
CREATE INDEX `runs_root` ON `runs` (`root_run_id`);--> statement-breakpoint
ALTER TABLE `threads` ADD `brief_doc_id` text;--> statement-breakpoint
ALTER TABLE `threads` ADD `report_doc_id` text;--> statement-breakpoint
ALTER TABLE `threads` ADD `delegation_id` text;