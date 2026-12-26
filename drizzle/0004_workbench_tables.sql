CREATE TABLE workbench_pool (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  display_code TEXT NOT NULL,
  name TEXT NOT NULL,
  market TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE UNIQUE INDEX workbench_pool_symbol ON workbench_pool (symbol);
--> statement-breakpoint
CREATE TABLE workbench_points (
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  close REAL NOT NULL,
  adj_close REAL NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX workbench_points_symbol_date ON workbench_points (symbol, date);
--> statement-breakpoint
CREATE TABLE workbench_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE workbench_temp (
  key TEXT PRIMARY KEY,
  value REAL,
  date TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
