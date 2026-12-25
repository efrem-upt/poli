CREATE TABLE `class_changes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`professor_id` text,
	`course_key` text NOT NULL,
	`group_id` integer NOT NULL,
	`kind` text NOT NULL,
	`student_id` text,
	`date` text NOT NULL,
	`start_min` integer NOT NULL,
	`published_room` text,
	`slot_option` integer DEFAULT false NOT NULL,
	`cancelled` integer DEFAULT false NOT NULL,
	`auto` integer DEFAULT false NOT NULL,
	`new_date` text NOT NULL,
	`new_start_min` integer NOT NULL,
	`new_end_min` integer NOT NULL,
	`room` text,
	`note` text,
	`updated_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`professor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`student_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `class_change_group` ON `class_changes` (`group_id`,`course_key`);--> statement-breakpoint
CREATE INDEX `class_change_student` ON `class_changes` (`student_id`);--> statement-breakpoint
CREATE TABLE `course_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`professor_id` text,
	`course_key` text NOT NULL,
	`group_id` integer NOT NULL,
	`kind` text NOT NULL,
	`student_id` text,
	`type` text NOT NULL,
	`title` text NOT NULL,
	`date` text NOT NULL,
	`start_min` integer NOT NULL,
	`end_min` integer NOT NULL,
	`room` text,
	`note` text,
	`updated_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`professor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`student_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `course_event_group` ON `course_events` (`group_id`,`course_key`);--> statement-breakpoint
CREATE INDEX `course_event_student` ON `course_events` (`student_id`);--> statement-breakpoint
CREATE TABLE `teaching_assignments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`professor_id` text NOT NULL,
	`course_key` text NOT NULL,
	`group_id` integer NOT NULL,
	`kind` text NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`professor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `teaching_unique` ON `teaching_assignments` (`professor_id`,`course_key`,`group_id`,`kind`);--> statement-breakpoint
CREATE INDEX `teaching_group` ON `teaching_assignments` (`group_id`);