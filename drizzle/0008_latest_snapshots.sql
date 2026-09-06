CREATE TABLE `latest_snapshots` (
	`item_id` integer NOT NULL,
	`metric` text NOT NULL,
	`value` integer NOT NULL,
	`captured_at` integer NOT NULL,
	PRIMARY KEY(`item_id`, `metric`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO `latest_snapshots` (item_id, metric, value, captured_at)
SELECT item_id, metric, value, captured_at FROM (
  SELECT item_id, metric, value, captured_at,
    ROW_NUMBER() OVER (PARTITION BY item_id, metric ORDER BY captured_at DESC, value DESC) rn
  FROM `snapshots`
) WHERE rn = 1;--> statement-breakpoint
CREATE TABLE `latest_old_snapshots` (
	`item_id` integer NOT NULL,
	`metric` text NOT NULL,
	`value` integer NOT NULL,
	`captured_at` integer NOT NULL,
	PRIMARY KEY(`item_id`, `metric`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO `latest_old_snapshots` (item_id, metric, value, captured_at)
SELECT item_id, metric, value, captured_at FROM (
  SELECT item_id, metric, value, captured_at,
    ROW_NUMBER() OVER (PARTITION BY item_id, metric ORDER BY captured_at DESC, value DESC) rn
  FROM `snapshots`
  WHERE captured_at <= unixepoch() - 3600
) WHERE rn = 1;