CREATE TABLE `agent_private` (
	`agent_id` text PRIMARY KEY NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`workspace_label` text,
	`workspace_path` text
);
--> statement-breakpoint
CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`name` text NOT NULL,
	`template` text NOT NULL,
	`runtime` text NOT NULL,
	`model` text NOT NULL,
	`call_rule` text NOT NULL,
	`allowed_callers` text DEFAULT '[]' NOT NULL,
	`accepts_agent_calls` integer DEFAULT false NOT NULL,
	`accepts_assignments` integer DEFAULT false NOT NULL,
	`skills` text DEFAULT '' NOT NULL,
	`system` integer DEFAULT false NOT NULL,
	`tool_policy` text NOT NULL,
	`daily_run_cap` integer NOT NULL,
	`workspace_label` text,
	`instructions` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`retired_at` integer,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`tool` text NOT NULL,
	`summary` text NOT NULL,
	`status` text NOT NULL,
	`decided_by` text,
	`created_at` integer NOT NULL,
	`decided_at` integer,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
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
CREATE TABLE `devices` (
	`device_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`box_pub` text NOT NULL,
	`sign_pub` text NOT NULL,
	`approved_by` text NOT NULL,
	`sig` text NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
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
CREATE TABLE `kv` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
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
	`keys` text DEFAULT '[]' NOT NULL,
	`source` text DEFAULT 'person' NOT NULL,
	`confidence` text DEFAULT 'high' NOT NULL,
	`supersedes` text,
	`valid_until` integer,
	`due_at` integer,
	`use_count` integer DEFAULT 0 NOT NULL,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ledger_thread` ON `ledger_entries` (`thread_id`,`status`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`seq` integer NOT NULL,
	`author_kind` text NOT NULL,
	`author_id` text,
	`body` text NOT NULL,
	`mentions` text DEFAULT '[]' NOT NULL,
	`reply_to` text,
	`chain_depth` integer DEFAULT 0 NOT NULL,
	`run_id` text,
	`card` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_thread_seq` ON `messages` (`thread_id`,`seq`);--> statement-breakpoint
CREATE TABLE `revs` (
	`item_id` text PRIMARY KEY NOT NULL,
	`rev` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `room_agents` (
	`room_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`added_at` integer NOT NULL,
	PRIMARY KEY(`room_id`, `agent_id`),
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `room_members` (
	`room_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`join_seq` integer DEFAULT 0 NOT NULL,
	`joined_at` integer NOT NULL,
	PRIMARY KEY(`room_id`, `user_id`),
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `rooms` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`owner_id` text NOT NULL,
	`settings` text NOT NULL,
	`epoch` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`triggered_by` text,
	`trigger_message_id` text,
	`origin_user_id` text NOT NULL,
	`purpose` text DEFAULT 'reply' NOT NULL,
	`parent_run_id` text,
	`root_run_id` text,
	`depth` integer DEFAULT 0 NOT NULL,
	`delegation_id` text,
	`chain_depth` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	`effective_policy` text NOT NULL,
	`runtime_session_id` text,
	`usage` text,
	`context_fill` real,
	`auth_source` text,
	`context_manifest` text,
	`context_prompt` text,
	`error` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`ended_at` integer,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `runs_agent` ON `runs` (`agent_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `runs_status` ON `runs` (`status`);--> statement-breakpoint
CREATE INDEX `runs_root` ON `runs` (`root_run_id`);--> statement-breakpoint
CREATE TABLE `scope_keys` (
	`scope` text NOT NULL,
	`epoch` integer NOT NULL,
	`key` text NOT NULL,
	PRIMARY KEY(`scope`, `epoch`)
);
--> statement-breakpoint
CREATE TABLE `search_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`room_id` text NOT NULL,
	`query` text NOT NULL,
	`kind` text NOT NULL,
	`best` real,
	`hits` integer NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `streams` (
	`stream` text PRIMARY KEY NOT NULL,
	`applied_seq` integer DEFAULT 0 NOT NULL,
	`acked_seq` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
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
CREATE TABLE `thread_members` (
	`thread_id` text NOT NULL,
	`member_kind` text NOT NULL,
	`member_id` text NOT NULL,
	PRIMARY KEY(`thread_id`, `member_kind`, `member_id`),
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `threads` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`kind` text NOT NULL,
	`parent_id` text,
	`owner_id` text,
	`title` text NOT NULL,
	`visibility` text NOT NULL,
	`status` text NOT NULL,
	`brief_doc_id` text,
	`report_doc_id` text,
	`delegation_id` text,
	`scope` text NOT NULL,
	`epoch` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `threads_room` ON `threads` (`room_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`handle` text NOT NULL,
	`display_name` text NOT NULL,
	`owner_rules` text DEFAULT '' NOT NULL,
	`is_admin` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_handle_unique` ON `users` (`handle`);