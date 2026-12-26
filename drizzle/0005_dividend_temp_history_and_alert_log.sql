CREATE TABLE dividend_temp_history (
  date TEXT PRIMARY KEY,
  value REAL NOT NULL,
  valuation REAL,
  crowding REAL,
  sentiment REAL,
  index_num REAL,
  source TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE workbench_alert_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'alert',
  metric TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT '',
  target_masked TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
