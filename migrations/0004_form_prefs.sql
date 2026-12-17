-- 新しい献立を作るときの入力内容（前回の条件）をユーザーごとに覚えておく

CREATE TABLE IF NOT EXISTS form_prefs (
  user_id INTEGER PRIMARY KEY,
  meals TEXT NOT NULL,
  days INTEGER NOT NULL,
  servings INTEGER NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
