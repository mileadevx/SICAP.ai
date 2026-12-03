CREATE TABLE `limit_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`month` integer NOT NULL,
	`day` integer NOT NULL,
	`scope` text,
	`created_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `limit_grant__user_id__idx` ON `limit_grant` (`user_id`);--> statement-breakpoint
ALTER TABLE `account_limit` ADD `list_results` integer;--> statement-breakpoint
ALTER TABLE `account_limit` ADD `contracts_day` integer;--> statement-breakpoint
ALTER TABLE `account_limit` DROP COLUMN `ten_min_rows`;