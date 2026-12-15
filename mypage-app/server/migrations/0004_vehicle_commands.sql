-- 車両コントロール（2026-12-15）のコマンドキュー。
-- Worker は認可を通ったコマンドを積むだけで、実行はオーナー側実行器が行う。
-- Worker 側でも CREATE TABLE IF NOT EXISTS するため、本マイグレーションは
-- 記録用（適用しなくても動作する）。
CREATE TABLE IF NOT EXISTS vehicle_commands (
  id          TEXT PRIMARY KEY,
  booking_no  TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  command     TEXT NOT NULL,   -- climate_on/climate_off/set_temp/lock/unlock/navigation
  params      TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'queued',  -- queued/running/done/failed/expired
  result      TEXT,
  created_at  INTEGER NOT NULL,
  claimed_at  INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vcmd_status ON vehicle_commands(status, created_at);
