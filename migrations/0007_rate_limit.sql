-- 連投制限のカウンタ（キーごとに count と窓の開始時刻を保存する）
-- 要望フォーム・ログイン・GitHub issue 自動作成の制限を D1 で共有する

CREATE TABLE IF NOT EXISTS rate_limit (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);
