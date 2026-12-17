-- 献立一覧の並び順（ドラッグ＆ドロップで並べ替えた順番を保存する）

ALTER TABLE menus ADD COLUMN position INTEGER;

-- これまでの表示順（作成日時の新しい順）をそのまま位置として埋める
UPDATE menus SET position = (
  SELECT COUNT(*) FROM menus m2
  WHERE m2.user_id IS menus.user_id
    AND (m2.created_at > menus.created_at OR (m2.created_at = menus.created_at AND m2.id > menus.id))
);

CREATE INDEX IF NOT EXISTS idx_menus_position ON menus(user_id, position);
