ALTER TABLE workbench_points ADD COLUMN high REAL;
--> statement-breakpoint
ALTER TABLE workbench_points ADD COLUMN low REAL;
--> statement-breakpoint
ALTER TABLE live_quotes ADD COLUMN day_high REAL;
--> statement-breakpoint
ALTER TABLE live_quotes ADD COLUMN day_low REAL;
