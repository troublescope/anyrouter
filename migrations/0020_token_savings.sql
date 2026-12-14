-- Bucket -1 is lifetime. Other buckets are UTC days since the Unix epoch.
CREATE TABLE token_savings (bucket INTEGER PRIMARY KEY, tokens INTEGER NOT NULL);
INSERT INTO token_savings SELECT -1, COALESCE(SUM(saved_tokens), 0) FROM usage_logs;
INSERT INTO token_savings SELECT created_at / 86400, SUM(saved_tokens)
  FROM usage_logs WHERE saved_tokens > 0 GROUP BY created_at / 86400;

CREATE TRIGGER savings_insert AFTER INSERT ON usage_logs WHEN NEW.saved_tokens > 0 BEGIN
  INSERT INTO token_savings VALUES (-1, NEW.saved_tokens), (NEW.created_at / 86400, NEW.saved_tokens)
    ON CONFLICT(bucket) DO UPDATE SET tokens = tokens + excluded.tokens;
END;
CREATE TRIGGER savings_delete AFTER DELETE ON usage_logs WHEN OLD.saved_tokens > 0 BEGIN
  UPDATE token_savings SET tokens = tokens - OLD.saved_tokens WHERE bucket IN (-1, OLD.created_at / 86400);
END;
CREATE TRIGGER savings_update AFTER UPDATE OF saved_tokens, created_at ON usage_logs BEGIN
  UPDATE token_savings SET tokens = tokens - OLD.saved_tokens WHERE bucket IN (-1, OLD.created_at / 86400);
  INSERT INTO token_savings VALUES (-1, NEW.saved_tokens), (NEW.created_at / 86400, NEW.saved_tokens)
    ON CONFLICT(bucket) DO UPDATE SET tokens = tokens + excluded.tokens;
END;
