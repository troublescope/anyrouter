ALTER TABLE usage_logs ADD COLUMN saved_tokens INTEGER NOT NULL DEFAULT 0 CHECK (saved_tokens >= 0);
ALTER TABLE usage_logs ADD COLUMN saved_chars INTEGER NOT NULL DEFAULT 0 CHECK (saved_chars >= 0);
ALTER TABLE usage_logs ADD COLUMN compression_failures INTEGER NOT NULL DEFAULT 0 CHECK (compression_failures >= 0);

CREATE TABLE token_saver_settings (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  min_size INTEGER NOT NULL DEFAULT 2048 CHECK (min_size BETWEEN 0 AND 65536),
  recent_cap INTEGER NOT NULL DEFAULT 16384 CHECK (recent_cap BETWEEN 512 AND 1048576),
  old_cap INTEGER NOT NULL DEFAULT 2048 CHECK (old_cap BETWEEN 256 AND recent_cap)
) STRICT;
INSERT INTO token_saver_settings (id) VALUES (1);
