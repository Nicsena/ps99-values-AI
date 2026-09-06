CREATE INDEX IF NOT EXISTS `snapshots_metric_item_captured_at_desc_idx`
  ON `snapshots` (`metric`, `item_id`, `captured_at` DESC);