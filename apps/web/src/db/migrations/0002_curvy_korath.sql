CREATE TABLE `account_limit` (
	`user_id` text PRIMARY KEY NOT NULL,
	`blocked` integer DEFAULT false NOT NULL,
	`day_rows` integer,
	`ten_min_rows` integer,
	`note` text,
	`updated_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
