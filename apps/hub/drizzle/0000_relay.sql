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
	`tool_policy` text NOT NULL,
	`daily_run_cap` integer NOT NULL,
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
	`ct` text NOT NULL,
	`status` text NOT NULL,
	`decided_by` text,
	`created_at` integer NOT NULL,
	`decided_at` integer,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `cursors` (
	`device_id` text NOT NULL,
	`stream` text NOT NULL,
	`acked_seq` integer NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`device_id`, `stream`)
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
	`idempotency_key` text NOT NULL,
	`child_run_id` text,
	`thread_id` text,
	`tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`deadline_at` integer,
	`ended_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delegations_idempotency_key_unique` ON `delegations` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `delegations_root` ON `delegations` (`root_run_id`);--> statement-breakpoint
CREATE TABLE `devices` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`box_pub` text NOT NULL,
	`sign_pub` text NOT NULL,
	`approved_by` text,
	`sig` text,
	`token_hash` text,
	`runtimes` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `devices_token_hash_unique` ON `devices` (`token_hash`);--> statement-breakpoint
CREATE TABLE `envelopes` (
	`scope` text NOT NULL,
	`epoch` integer NOT NULL,
	`device_id` text NOT NULL,
	`sealed` text NOT NULL,
	`by_device` text NOT NULL,
	PRIMARY KEY(`scope`, `epoch`, `device_id`)
);
--> statement-breakpoint
CREATE TABLE `events` (
	`stream` text NOT NULL,
	`seq` integer NOT NULL,
	`event_id` text NOT NULL,
	`thread_id` text,
	`kind` text NOT NULL,
	`scope` text NOT NULL,
	`epoch` integer NOT NULL,
	`author_device` text,
	`items` text NOT NULL,
	`routing` text,
	`ct` text,
	`sig` text,
	`meta` text,
	`at` integer NOT NULL,
	`pruned_at` integer,
	PRIMARY KEY(`stream`, `seq`)
);
--> statement-breakpoint
CREATE INDEX `events_thread` ON `events` (`thread_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `events_event_id` ON `events` (`stream`,`event_id`);--> statement-breakpoint
CREATE TABLE `invites` (
	`id` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_by` text,
	`used_at` integer,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`used_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `invites_code_hash_unique` ON `invites` (`code_hash`);--> statement-breakpoint
CREATE TABLE `item_revs` (
	`stream` text NOT NULL,
	`item_id` text NOT NULL,
	`rev` integer NOT NULL,
	PRIMARY KEY(`stream`, `item_id`)
);
--> statement-breakpoint
CREATE TABLE `pair_codes` (
	`code_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`by_device` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`device_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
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
	`join_seq` integer NOT NULL,
	`joined_at` integer NOT NULL,
	`removed_at` integer,
	`scribe_helper` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`room_id`, `user_id`),
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `rooms` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`settings` text NOT NULL,
	`epoch` integer DEFAULT 1 NOT NULL,
	`meta_ct` text NOT NULL,
	`seq` integer DEFAULT 0 NOT NULL,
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
	`trigger_seq` integer DEFAULT 0 NOT NULL,
	`origin_user_id` text NOT NULL,
	`purpose` text DEFAULT 'reply' NOT NULL,
	`parent_run_id` text,
	`root_run_id` text,
	`depth` integer DEFAULT 0 NOT NULL,
	`delegation_id` text,
	`chain_depth` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	`effective_policy` text NOT NULL,
	`device_id` text,
	`runtime_session_id` text,
	`usage` text,
	`context_fill` real,
	`auth_source` text,
	`error` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`ended_at` integer,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `runs_agent` ON `runs` (`agent_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `runs_status` ON `runs` (`status`);--> statement-breakpoint
CREATE INDEX `runs_root` ON `runs` (`root_run_id`);--> statement-breakpoint
CREATE TABLE `scribe_leases` (
	`room_id` text PRIMARY KEY NOT NULL,
	`device_id` text,
	`token` integer DEFAULT 0 NOT NULL,
	`expires_at` integer DEFAULT 0 NOT NULL,
	`checkpoint` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_hash_unique` ON `sessions` (`token_hash`);--> statement-breakpoint
CREATE TABLE `snapshots` (
	`room_id` text NOT NULL,
	`upto_seq` integer NOT NULL,
	`epoch` integer NOT NULL,
	`ct` blob NOT NULL,
	`sig` text NOT NULL,
	`author_device` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`room_id`, `upto_seq`)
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
	`visibility` text NOT NULL,
	`status` text NOT NULL,
	`scope` text NOT NULL,
	`epoch` integer DEFAULT 1 NOT NULL,
	`meta_ct` text NOT NULL,
	`brief_doc_id` text,
	`report_doc_id` text,
	`delegation_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `threads_room` ON `threads` (`room_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`handle` text NOT NULL,
	`display_name` text NOT NULL,
	`github_id` text,
	`is_admin` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_handle_unique` ON `users` (`handle`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_github_id_unique` ON `users` (`github_id`);