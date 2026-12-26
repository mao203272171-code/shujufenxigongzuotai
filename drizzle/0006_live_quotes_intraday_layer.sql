CREATE TABLE `live_quotes` (
	`key` text PRIMARY KEY NOT NULL,
	`symbol` text DEFAULT '' NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`price` real NOT NULL,
	`change_pct` real,
	`prev_close` real,
	`quote_time` text DEFAULT '' NOT NULL,
	`market_state` text DEFAULT '' NOT NULL,
	`source` text DEFAULT '' NOT NULL,
	`updated_at` text DEFAULT '' NOT NULL
);
