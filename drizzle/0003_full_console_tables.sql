CREATE TABLE series_points_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  series_key TEXT NOT NULL,
  date TEXT NOT NULL,
  value REAL NOT NULL,
  volume REAL,
  partial INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
DROP TABLE series_points;
--> statement-breakpoint
ALTER TABLE series_points_new RENAME TO series_points;
--> statement-breakpoint
CREATE UNIQUE INDEX series_points_key_date ON series_points (series_key, date);
--> statement-breakpoint
CREATE TABLE refresh_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finished_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE calendar_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  time_text TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  impact TEXT NOT NULL DEFAULT '',
  forecast TEXT NOT NULL DEFAULT '',
  previous TEXT NOT NULL DEFAULT '',
  explain TEXT NOT NULL DEFAULT '',
  watch TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE INDEX calendar_events_date ON calendar_events (date);
--> statement-breakpoint
CREATE TABLE cloud_stocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  sector TEXT NOT NULL,
  industry TEXT NOT NULL DEFAULT '',
  weight_pct REAL NOT NULL DEFAULT 0,
  cap_value REAL,
  price REAL NOT NULL DEFAULT 0,
  date TEXT NOT NULL DEFAULT '',
  d1 REAL NOT NULL DEFAULT 0,
  w1 REAL,
  m1 REAL,
  m3 REAL,
  m6 REAL,
  ytd REAL,
  y1 REAL,
  ma50_diff REAL,
  ma200_diff REAL,
  from_high REAL NOT NULL DEFAULT 0,
  pre_pct REAL,
  size_basis TEXT NOT NULL DEFAULT 'cap'
);
--> statement-breakpoint
CREATE UNIQUE INDEX cloud_stocks_market_code ON cloud_stocks (market, code);
--> statement-breakpoint
CREATE TABLE chronicle_data (
  key TEXT PRIMARY KEY NOT NULL,
  payload TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE fib_anchors (
  key TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  high REAL NOT NULL,
  high_date TEXT NOT NULL,
  low REAL NOT NULL,
  low_date TEXT NOT NULL,
  close REAL NOT NULL,
  close_date TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  verify_source TEXT NOT NULL DEFAULT '',
  verify_high REAL,
  verify_high_date TEXT NOT NULL DEFAULT '',
  verify_low REAL,
  verify_low_date TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE forward_pe (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  date TEXT NOT NULL,
  value REAL NOT NULL,
  avg5 REAL,
  avg10 REAL,
  source TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE UNIQUE INDEX forward_pe_key_date ON forward_pe (key, date);
--> statement-breakpoint
CREATE TABLE server_secrets (
  name TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
INSERT OR IGNORE INTO server_secrets (name, value, updated_at)
  SELECT key, value, '' FROM settings WHERE key IN ('fred_api_key', 'bea_api_key');
--> statement-breakpoint
CREATE TABLE ai_news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  published_date TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE UNIQUE INDEX ai_news_url ON ai_news (url);
