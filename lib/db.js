import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { aggregateShopping } from './aggregate.js';
import { categoryIndex } from './meta.js';

function parseRecipeJson(json) {
  try {
    const value = JSON.parse(json);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

export function openDb(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS menus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      start_date TEXT,
      source TEXT NOT NULL DEFAULT 'chatgpt',
      user_id INTEGER,
      position INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      menu_id INTEGER NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
      date TEXT,
      day_label TEXT NOT NULL,
      position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day_id INTEGER NOT NULL REFERENCES days(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      recipe_json TEXT NOT NULL,
      position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shopping_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      menu_id INTEGER NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      quantity TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'その他',
      checked INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS form_prefs (
      user_id INTEGER PRIMARY KEY,
      meals TEXT NOT NULL,
      days INTEGER NOT NULL,
      servings INTEGER NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      contact TEXT NOT NULL DEFAULT '',
      page TEXT NOT NULL DEFAULT '',
      user_id INTEGER,
      created_at TEXT NOT NULL,
      issue_url TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback(created_at);
    CREATE INDEX IF NOT EXISTS idx_days_menu ON days(menu_id);
    CREATE INDEX IF NOT EXISTS idx_meals_day ON meals(day_id);
    CREATE INDEX IF NOT EXISTS idx_items_menu ON shopping_items(menu_id);
  `);
  // アカウント対応前の DB ファイルを開くときは列を追加する
  const menuColumns = db.prepare('PRAGMA table_info(menus)').all();
  if (!menuColumns.some((column) => column.name === 'user_id')) {
    db.exec('ALTER TABLE menus ADD COLUMN user_id INTEGER');
  }
  // 並び替え対応前の DB ファイルには位置の列を追加し、これまでの表示順（新しい順）で埋める
  if (!menuColumns.some((column) => column.name === 'position')) {
    db.exec('ALTER TABLE menus ADD COLUMN position INTEGER');
    db.exec(`
      UPDATE menus SET position = (
        SELECT COUNT(*) FROM menus m2
        WHERE m2.user_id IS menus.user_id
          AND (m2.created_at > menus.created_at OR (m2.created_at = menus.created_at AND m2.id > menus.id))
      )
    `);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_menus_position ON menus(user_id, position)');
  // feedback の issue_url 対応前の DB ファイルを開くときは列を追加する
  const feedbackColumns = db.prepare('PRAGMA table_info(feedback)').all();
  if (!feedbackColumns.some((column) => column.name === 'issue_url')) {
    db.exec('ALTER TABLE feedback ADD COLUMN issue_url TEXT');
  }
  return db;
}

export function listMenus(db, userId = null) {
  return db
    .prepare(
      `SELECT
         m.id,
         m.title,
         m.start_date AS startDate,
         m.source,
         m.created_at AS createdAt,
         (SELECT MIN(d.date) FROM days d WHERE d.menu_id = m.id) AS firstDayDate,
         (SELECT MAX(d.date) FROM days d WHERE d.menu_id = m.id) AS endDate,
         (SELECT COUNT(*) FROM days d WHERE d.menu_id = m.id) AS dayCount,
         (SELECT COUNT(*) FROM meals ml JOIN days d ON ml.day_id = d.id WHERE d.menu_id = m.id) AS mealCount,
         (SELECT COUNT(*) FROM shopping_items s WHERE s.menu_id = m.id) AS itemCount,
         (SELECT COUNT(*) FROM shopping_items s WHERE s.menu_id = m.id AND s.checked = 1) AS checkedCount
       FROM menus m
       WHERE m.user_id IS ?
       ORDER BY m.position IS NULL, m.position ASC, m.created_at DESC, m.id DESC`,
    )
    .all(userId)
    .map((row) => {
      const { firstDayDate, ...menu } = row;
      return {
        ...menu,
        startDate: menu.startDate ?? firstDayDate ?? null,
        dayCount: Number(menu.dayCount),
        mealCount: Number(menu.mealCount),
        itemCount: Number(menu.itemCount),
        checkedCount: Number(menu.checkedCount),
      };
    });
}

/**
 * その利用者の全献立表から、日付のある日をすべて返す（カレンダー用・レシピは含めない）。
 * 同じ日付に複数の献立があっても、すべて別の行として返す。
 */
export function listCalendarDays(db, userId = null) {
  const dayRows = db
    .prepare(
      `SELECT
         m.id AS menuId,
         m.title AS menuTitle,
         d.id AS id,
         d.date AS date,
         d.day_label AS dayLabel
       FROM days d
       JOIN menus m ON m.id = d.menu_id
       WHERE m.user_id IS ? AND d.date IS NOT NULL AND d.date <> ''
       ORDER BY m.position IS NULL, m.position ASC, m.created_at DESC, m.id DESC, d.position ASC, d.id ASC`,
    )
    .all(userId);
  const mealRows = db
    .prepare(
      `SELECT ml.day_id AS dayId, ml.type AS type, ml.name AS name
       FROM meals ml
       JOIN days d ON d.id = ml.day_id
       JOIN menus m ON m.id = d.menu_id
       WHERE m.user_id IS ? AND d.date IS NOT NULL AND d.date <> ''
       ORDER BY ml.position ASC, ml.id ASC`,
    )
    .all(userId);
  const mealsByDay = new Map();
  for (const meal of mealRows) {
    const list = mealsByDay.get(meal.dayId);
    if (list) list.push({ type: meal.type, name: meal.name });
    else mealsByDay.set(meal.dayId, [{ type: meal.type, name: meal.name }]);
  }
  return dayRows.map((day) => ({
    menuId: day.menuId,
    menuTitle: day.menuTitle,
    id: day.id,
    date: day.date,
    dayLabel: day.dayLabel,
    meals: mealsByDay.get(day.id) ?? [],
  }));
}

export function getMenu(db, id, userId = null) {
  const menu = db
    .prepare('SELECT id, title, start_date AS startDate, source, created_at AS createdAt FROM menus WHERE id = ? AND user_id IS ?')
    .get(id, userId);
  if (!menu) return null;

  const dayRows = db
    .prepare('SELECT id, date, day_label AS dayLabel, position FROM days WHERE menu_id = ? ORDER BY position, id')
    .all(id);
  const mealStmt = db.prepare('SELECT id, type, name, recipe_json AS recipeJson FROM meals WHERE day_id = ? ORDER BY position, id');

  const days = dayRows.map((day) => {
    const meals = mealStmt.all(day.id).map((meal) => ({
      id: meal.id,
      type: meal.type,
      name: meal.name,
      recipe: parseRecipeJson(meal.recipeJson),
    }));
    return { id: day.id, date: day.date, dayLabel: day.dayLabel, meals };
  });

  const items = db
    .prepare('SELECT id, name, quantity, category, checked, position FROM shopping_items WHERE menu_id = ? ORDER BY position, id')
    .all(id)
    .map((item) => ({
      id: item.id,
      name: item.name,
      quantity: item.quantity,
      category: item.category,
      checked: Boolean(item.checked),
      position: item.position,
    }))
    .sort((a, b) => categoryIndex(a.category) - categoryIndex(b.category) || a.position - b.position)
    .map(({ position: _position, ...item }) => item);

  return { ...menu, days, shoppingItems: items };
}

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

/** 正規化済みの献立を保存し、保存後の献立（id付き）を返す */
export function createMenu(db, plan, source = 'chatgpt', userId = null) {
  const createdAt = new Date().toISOString();
  let menuId;
  let inTransaction = false;
  try {
    db.exec('BEGIN');
    inTransaction = true;
    // 新しい献立はこれまでどおり先頭に置く
    const position = Number(
      db.prepare('SELECT COALESCE(MIN(position), 0) - 1 AS pos FROM menus WHERE user_id IS ?').get(userId).pos,
    );
    const info = db
      .prepare('INSERT INTO menus (title, start_date, source, user_id, created_at, position) VALUES (?, ?, ?, ?, ?, ?)')
      .run(plan.title, plan.startDate ?? null, source, userId, createdAt, position);
    menuId = Number(info.lastInsertRowid);

    const insertDay = db.prepare('INSERT INTO days (menu_id, date, day_label, position) VALUES (?, ?, ?, ?)');
    const insertMeal = db.prepare('INSERT INTO meals (day_id, type, name, recipe_json, position) VALUES (?, ?, ?, ?, ?)');
    const allMeals = [];

    plan.days.forEach((day, dayIndex) => {
      const dayInfo = insertDay.run(menuId, day.date ?? null, day.dayLabel ?? `${dayIndex + 1}日目`, dayIndex);
      const dayId = Number(dayInfo.lastInsertRowid);
      day.meals.forEach((meal, mealIndex) => {
        insertMeal.run(dayId, meal.type ?? 'other', meal.name, JSON.stringify(meal.recipe ?? {}), mealIndex);
        allMeals.push(meal);
      });
    });

    const insertItem = db.prepare(
      'INSERT INTO shopping_items (menu_id, name, quantity, category, checked, position) VALUES (?, ?, ?, ?, 0, ?)',
    );
    aggregateShopping(allMeals).forEach((item, index) => {
      insertItem.run(menuId, item.name, item.quantity, item.category, index);
    });

    // 読み取りまでトランザクション内で行い、保存成功後に 500 を返さないようにする
    const menu = getMenu(db, menuId, userId);
    db.exec('COMMIT');
    inTransaction = false;
    return menu;
  } catch (err) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ロールバック失敗は元のエラーを優先する
      }
    }
    throw err;
  }
}

/** 対象の日を date（無ければ dayLabel、それでも1日だけならその日）で探す */
function findTargetDay(rows, day) {
  if (!rows.length) return null;
  if (day.date) return rows.find((row) => row.date === day.date) ?? null;
  const byLabel = day.dayLabel ? rows.find((row) => row.dayLabel === day.dayLabel) : null;
  if (byLabel) return byLabel;
  return rows.length === 1 ? rows[0] : null;
}

/**
 * 保存済みの献立のうち、1日分の料理だけを置き換える。
 * 買い物リストは全料理の材料から作り直し、同じ名前の項目のチェックは引き継ぐ。
 * 対象の日が見つからない・献立が無いときは null を返す。
 */
export function updateMenuDay(db, menuId, day, userId = null) {
  if (!validId(menuId) || !day || !Array.isArray(day.meals)) return null;
  const menu = db.prepare('SELECT id FROM menus WHERE id = ? AND user_id IS ?').get(menuId, userId);
  if (!menu) return null;
  const dayRows = db
    .prepare('SELECT id, date, day_label AS dayLabel FROM days WHERE menu_id = ? ORDER BY position, id')
    .all(menuId);
  const target = findTargetDay(dayRows, day);
  if (!target) return null;

  let inTransaction = false;
  try {
    db.exec('BEGIN');
    inTransaction = true;
    db.prepare('DELETE FROM meals WHERE day_id = ?').run(target.id);
    const insertMeal = db.prepare('INSERT INTO meals (day_id, type, name, recipe_json, position) VALUES (?, ?, ?, ?, ?)');
    day.meals.forEach((meal, index) => {
      insertMeal.run(target.id, meal.type ?? 'other', meal.name, JSON.stringify(meal.recipe ?? {}), index);
    });
    if (day.dayLabel) {
      db.prepare('UPDATE days SET day_label = ? WHERE id = ?').run(day.dayLabel, target.id);
    }

    const allMeals = db
      .prepare('SELECT recipe_json AS recipeJson FROM meals WHERE day_id IN (SELECT id FROM days WHERE menu_id = ?)')
      .all(menuId)
      .map((row) => ({ recipe: parseRecipeJson(row.recipeJson) }));
    const checkedNames = new Set(
      db
        .prepare('SELECT name FROM shopping_items WHERE menu_id = ? AND checked = 1')
        .all(menuId)
        .map((row) => row.name),
    );
    db.prepare('DELETE FROM shopping_items WHERE menu_id = ?').run(menuId);
    const insertItem = db.prepare(
      'INSERT INTO shopping_items (menu_id, name, quantity, category, checked, position) VALUES (?, ?, ?, ?, ?, ?)',
    );
    aggregateShopping(allMeals).forEach((item, index) => {
      insertItem.run(menuId, item.name, item.quantity, item.category, checkedNames.has(item.name) ? 1 : 0, index);
    });

    const updated = getMenu(db, menuId, userId);
    db.exec('COMMIT');
    inTransaction = false;
    return updated;
  } catch (err) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ロールバック失敗は元のエラーを優先する
      }
    }
    throw err;
  }
}

export function deleteMenu(db, id, userId = null) {
  if (!validId(id)) return false;
  const info = db.prepare('DELETE FROM menus WHERE id = ? AND user_id IS ?').run(id, userId);
  return Number(info.changes) > 0;
}

/** 献立一覧の並び順を保存する。ids は利用者の全献立IDを並べ替え後の順に並べたもの。 */
export function reorderMenus(db, ids, userId = null) {
  if (!Array.isArray(ids) || ids.length === 0) return false;
  if (ids.some((id) => !validId(id))) return false;
  if (new Set(ids).size !== ids.length) return false;
  const existing = db
    .prepare('SELECT id FROM menus WHERE user_id IS ?')
    .all(userId)
    .map((row) => Number(row.id));
  if (existing.length !== ids.length) return false;
  const owned = new Set(existing);
  if (ids.some((id) => !owned.has(id))) return false;

  let inTransaction = false;
  try {
    db.exec('BEGIN');
    inTransaction = true;
    const update = db.prepare('UPDATE menus SET position = ? WHERE id = ? AND user_id IS ?');
    ids.forEach((id, index) => update.run(index, id, userId));
    db.exec('COMMIT');
    inTransaction = false;
    return true;
  } catch (err) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ロールバック失敗は元のエラーを優先する
      }
    }
    throw err;
  }
}

export function setItemChecked(db, menuId, itemId, checked, userId = null) {
  if (!validId(menuId) || !validId(itemId)) return null;
  const info = db
    .prepare('UPDATE shopping_items SET checked = ? WHERE id = ? AND menu_id IN (SELECT id FROM menus WHERE id = ? AND user_id IS ?)')
    .run(checked ? 1 : 0, itemId, menuId, userId);
  if (Number(info.changes) === 0) return null;
  return { id: itemId, checked: Boolean(checked) };
}

/** 要望を保存する（IPアドレスなどは保存しない） */
export function createFeedback(db, feedback, userId = null) {
  const createdAt = new Date().toISOString();
  const info = db
    .prepare('INSERT INTO feedback (kind, body, name, contact, page, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(feedback.kind, feedback.body, feedback.name, feedback.contact, feedback.page, userId, createdAt);
  return { id: Number(info.lastInsertRowid), ...feedback, userId, createdAt };
}

/** 要望一覧（管理者用）。新しい順に返す。 */
export function listFeedback(db) {
  return db
    .prepare(
      'SELECT id, kind, body, name, contact, page, user_id AS userId, created_at AS createdAt, issue_url AS issueUrl FROM feedback ORDER BY created_at DESC, id DESC',
    )
    .all();
}

/** 1件の要望を ID で返す */
export function getFeedback(db, id) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return db
    .prepare(
      'SELECT id, kind, body, name, contact, page, user_id AS userId, created_at AS createdAt, issue_url AS issueUrl FROM feedback WHERE id = ?',
    )
    .get(id) ?? null;
}

/** issue 作成後の GitHub issue URL を保存する */
export function setFeedbackIssue(db, id, url) {
  if (!Number.isSafeInteger(id) || id <= 0 || !url) return null;
  db.prepare('UPDATE feedback SET issue_url = ? WHERE id = ?').run(url, id);
  return { id, issueUrl: url };
}

/** 前回の「新しい献立」フォームの入力内容を返す（未保存なら null）。ローカル版は user_id 0 を使う。 */
export function getFormPrefs(db, userId = null) {
  const key = Number.isSafeInteger(userId) && userId > 0 ? userId : 0;
  const row = db.prepare('SELECT meals, days, servings, notes FROM form_prefs WHERE user_id = ?').get(key);
  if (!row) return null;
  let meals;
  try {
    meals = JSON.parse(row.meals);
  } catch {
    return null;
  }
  if (!Array.isArray(meals)) return null;
  return {
    meals: meals.filter((type) => ['breakfast', 'lunch', 'dinner'].includes(type)),
    days: Number(row.days),
    servings: Number(row.servings),
    notes: String(row.notes ?? ''),
  };
}

/** 前回の「新しい献立」フォームの入力内容をユーザーごとに保存する。 */
export function saveFormPrefs(db, prefs, userId = null) {
  const key = Number.isSafeInteger(userId) && userId > 0 ? userId : 0;
  db.prepare(
    `INSERT INTO form_prefs (user_id, meals, days, servings, notes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       meals = excluded.meals,
       days = excluded.days,
       servings = excluded.servings,
       notes = excluded.notes,
       updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(prefs.meals), prefs.days, prefs.servings, prefs.notes, new Date().toISOString());
}
