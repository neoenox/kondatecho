// Cloudflare D1（無料枠のサーバーレス SQLite）版のデータ層。lib/db.js と同じデータ形を返す。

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

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

async function listMenus(d1, userId = null) {
  const { results } = await d1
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
    .bind(userId)
    .all();

  return results.map((row) => {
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
async function listCalendarDays(d1, userId = null) {
  const [dayResult, mealResult] = await Promise.all([
    d1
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
      .bind(userId)
      .all(),
    d1
      .prepare(
        `SELECT ml.day_id AS dayId, ml.type AS type, ml.name AS name
         FROM meals ml
         JOIN days d ON d.id = ml.day_id
         JOIN menus m ON m.id = d.menu_id
         WHERE m.user_id IS ? AND d.date IS NOT NULL AND d.date <> ''
         ORDER BY ml.position ASC, ml.id ASC`,
      )
      .bind(userId)
      .all(),
  ]);
  const mealsByDay = new Map();
  for (const meal of mealResult.results) {
    const list = mealsByDay.get(meal.dayId);
    if (list) list.push({ type: meal.type, name: meal.name });
    else mealsByDay.set(meal.dayId, [{ type: meal.type, name: meal.name }]);
  }
  return dayResult.results.map((day) => ({
    menuId: day.menuId,
    menuTitle: day.menuTitle,
    id: day.id,
    date: day.date,
    dayLabel: day.dayLabel,
    meals: mealsByDay.get(day.id) ?? [],
  }));
}

async function getMenu(d1, id, userId = null) {
  if (!validId(id)) return null;
  const menu = await d1
    .prepare('SELECT id, title, start_date AS startDate, source, created_at AS createdAt FROM menus WHERE id = ? AND user_id IS ?')
    .bind(id, userId)
    .first();
  if (!menu) return null;

  const dayRows = (
    await d1
      .prepare('SELECT id, date, day_label AS dayLabel, position FROM days WHERE menu_id = ? ORDER BY position, id')
      .bind(id)
      .all()
  ).results;
  const mealStmt = d1.prepare('SELECT id, type, name, recipe_json AS recipeJson FROM meals WHERE day_id = ? ORDER BY position, id');

  const days = [];
  for (const day of dayRows) {
    const meals = (await mealStmt.bind(day.id).all()).results.map((meal) => ({
      id: meal.id,
      type: meal.type,
      name: meal.name,
      recipe: parseRecipeJson(meal.recipeJson),
    }));
    days.push({ id: day.id, date: day.date, dayLabel: day.dayLabel, meals });
  }

  const items = (
    await d1
      .prepare('SELECT id, name, quantity, category, checked, position FROM shopping_items WHERE menu_id = ? ORDER BY position, id')
      .bind(id)
      .all()
  ).results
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

/** 献立を保存する。途中で失敗したら保存済みの行を削除してからエラーを返す（D1 には対話的トランザクションがないため）。 */
async function createMenu(d1, plan, source = 'chatgpt', userId = null) {
  const createdAt = new Date().toISOString();
  // 新しい献立はこれまでどおり先頭に置く
  const posRow = await d1
    .prepare('SELECT COALESCE(MIN(position), 0) - 1 AS pos FROM menus WHERE user_id IS ?')
    .bind(userId)
    .first();
  const position = Number(posRow?.pos ?? -1);
  const info = await d1
    .prepare('INSERT INTO menus (title, start_date, source, user_id, created_at, position) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(plan.title, plan.startDate ?? null, source, userId, createdAt, position)
    .run();
  const menuId = Number(info.meta.last_row_id);

  try {
    const allMeals = [];
    const insertDay = d1.prepare('INSERT INTO days (menu_id, date, day_label, position) VALUES (?, ?, ?, ?)');
    for (const [dayIndex, day] of plan.days.entries()) {
      const dayInfo = await insertDay
        .bind(menuId, day.date ?? null, day.dayLabel ?? `${dayIndex + 1}日目`, dayIndex)
        .run();
      const dayId = Number(dayInfo.meta.last_row_id);
      day.meals.forEach((meal) => allMeals.push(meal));
      if (day.meals.length === 0) continue;
      const insertMeal = d1.prepare(
        'INSERT INTO meals (day_id, type, name, recipe_json, position) VALUES (?, ?, ?, ?, ?)',
      );
      await d1.batch(
        day.meals.map((meal, mealIndex) =>
          insertMeal.bind(dayId, meal.type ?? 'other', meal.name, JSON.stringify(meal.recipe ?? {}), mealIndex),
        ),
      );
    }

    const shopping = aggregateShopping(allMeals);
    if (shopping.length > 0) {
      const insertItem = d1.prepare(
        'INSERT INTO shopping_items (menu_id, name, quantity, category, checked, position) VALUES (?, ?, ?, ?, 0, ?)',
      );
      await d1.batch(
        shopping.map((item, index) => insertItem.bind(menuId, item.name, item.quantity, item.category, index)),
      );
    }

    const menu = await getMenu(d1, menuId, userId);
    if (!menu) throw new Error('保存した献立を読み出せませんでした。');
    return menu;
  } catch (err) {
    try {
      await d1.batch([
        d1.prepare('DELETE FROM shopping_items WHERE menu_id = ?').bind(menuId),
        d1.prepare('DELETE FROM meals WHERE day_id IN (SELECT id FROM days WHERE menu_id = ?)').bind(menuId),
        d1.prepare('DELETE FROM days WHERE menu_id = ?').bind(menuId),
        d1.prepare('DELETE FROM menus WHERE id = ?').bind(menuId),
      ]);
    } catch {
      // 後始末の失敗より元のエラーを優先する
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
 * 保存済みの献立のうち、1日分の料理だけを置き換える（D1 版）。
 * 買い物リストは全料理の材料から作り直し、同じ名前の項目のチェックは引き継ぐ。
 */
async function updateMenuDay(d1, menuId, day, userId = null) {
  if (!validId(menuId) || !day || !Array.isArray(day.meals)) return null;
  const menu = await d1
    .prepare('SELECT id FROM menus WHERE id = ? AND user_id IS ?')
    .bind(menuId, userId)
    .first();
  if (!menu) return null;
  const dayRows = (
    await d1
      .prepare('SELECT id, date, day_label AS dayLabel FROM days WHERE menu_id = ? ORDER BY position, id')
      .bind(menuId)
      .all()
  ).results;
  const target = findTargetDay(dayRows, day);
  if (!target) return null;

  const otherRows = (
    await d1
      .prepare(
        'SELECT ml.recipe_json AS recipeJson FROM meals ml JOIN days d ON ml.day_id = d.id WHERE d.menu_id = ? AND d.id <> ?',
      )
      .bind(menuId, target.id)
      .all()
  ).results;
  const allMeals = [
    ...otherRows.map((row) => ({ recipe: parseRecipeJson(row.recipeJson) })),
    ...day.meals.map((meal) => ({ recipe: meal.recipe ?? {} })),
  ];
  const checkedRows = (
    await d1
      .prepare('SELECT name FROM shopping_items WHERE menu_id = ? AND checked = 1')
      .bind(menuId)
      .all()
  ).results;
  const checkedNames = new Set(checkedRows.map((row) => row.name));
  const shopping = aggregateShopping(allMeals);

  const insertMeal = d1.prepare('INSERT INTO meals (day_id, type, name, recipe_json, position) VALUES (?, ?, ?, ?, ?)');
  const insertItem = d1.prepare(
    'INSERT INTO shopping_items (menu_id, name, quantity, category, checked, position) VALUES (?, ?, ?, ?, ?, ?)',
  );
  await d1.batch([
    d1.prepare('DELETE FROM meals WHERE day_id = ?').bind(target.id),
    ...day.meals.map((meal, index) =>
      insertMeal.bind(target.id, meal.type ?? 'other', meal.name, JSON.stringify(meal.recipe ?? {}), index),
    ),
    ...(day.dayLabel ? [d1.prepare('UPDATE days SET day_label = ? WHERE id = ?').bind(day.dayLabel, target.id)] : []),
    d1.prepare('DELETE FROM shopping_items WHERE menu_id = ?').bind(menuId),
    ...shopping.map((item, index) =>
      insertItem.bind(menuId, item.name, item.quantity, item.category, checkedNames.has(item.name) ? 1 : 0, index),
    ),
  ]);

  return getMenu(d1, menuId, userId);
}

async function deleteMenu(d1, id, userId = null) {
  if (!validId(id)) return false;
  const results = await d1.batch([
    d1.prepare('DELETE FROM shopping_items WHERE menu_id IN (SELECT id FROM menus WHERE id = ? AND user_id IS ?)').bind(id, userId),
    d1.prepare('DELETE FROM meals WHERE day_id IN (SELECT id FROM days WHERE menu_id IN (SELECT id FROM menus WHERE id = ? AND user_id IS ?))').bind(id, userId),
    d1.prepare('DELETE FROM days WHERE menu_id IN (SELECT id FROM menus WHERE id = ? AND user_id IS ?)').bind(id, userId),
    d1.prepare('DELETE FROM menus WHERE id = ? AND user_id IS ?').bind(id, userId),
  ]);
  return Number(results[3]?.meta?.changes ?? 0) > 0;
}

/** 献立一覧の並び順を保存する。ids は利用者の全献立IDを並べ替え後の順に並べたもの。 */
async function reorderMenus(d1, ids, userId = null) {
  if (!Array.isArray(ids) || ids.length === 0) return false;
  if (ids.some((id) => !validId(id))) return false;
  if (new Set(ids).size !== ids.length) return false;
  const existing = (
    await d1.prepare('SELECT id FROM menus WHERE user_id IS ?').bind(userId).all()
  ).results.map((row) => Number(row.id));
  if (existing.length !== ids.length) return false;
  const owned = new Set(existing);
  if (ids.some((id) => !owned.has(id))) return false;

  const update = d1.prepare('UPDATE menus SET position = ? WHERE id = ? AND user_id IS ?');
  await d1.batch(ids.map((id, index) => update.bind(index, id, userId)));
  return true;
}

async function setItemChecked(d1, menuId, itemId, checked, userId = null) {
  if (!validId(menuId) || !validId(itemId)) return null;
  const info = await d1
    .prepare('UPDATE shopping_items SET checked = ? WHERE id = ? AND menu_id IN (SELECT id FROM menus WHERE id = ? AND user_id IS ?)')
    .bind(checked ? 1 : 0, itemId, menuId, userId)
    .run();
  if (Number(info.meta.changes) === 0) return null;
  return { id: itemId, checked: Boolean(checked) };
}

async function getFormPrefs(d1, userId = null) {
  const key = Number.isSafeInteger(userId) && userId > 0 ? userId : 0;
  const row = await d1
    .prepare('SELECT meals, days, servings, notes FROM form_prefs WHERE user_id = ?')
    .bind(key)
    .first();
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

async function saveFormPrefs(d1, prefs, userId = null) {
  const key = Number.isSafeInteger(userId) && userId > 0 ? userId : 0;
  await d1
    .prepare(
      `INSERT INTO form_prefs (user_id, meals, days, servings, notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         meals = excluded.meals,
         days = excluded.days,
         servings = excluded.servings,
         notes = excluded.notes,
         updated_at = excluded.updated_at`,
    )
    .bind(key, JSON.stringify(prefs.meals), prefs.days, prefs.servings, prefs.notes, new Date().toISOString())
    .run();
}

/** 要望を保存する（IPアドレスなどは保存しない） */
async function createFeedback(d1, feedback, userId = null) {
  const createdAt = new Date().toISOString();
  const info = await d1
    .prepare('INSERT INTO feedback (kind, body, name, contact, page, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(feedback.kind, feedback.body, feedback.name, feedback.contact, feedback.page, userId, createdAt)
    .run();
  return { id: Number(info.meta.last_row_id), ...feedback, userId, createdAt };
}

/** 要望一覧（管理者用）。新しい順に返す。 */
async function listFeedback(d1) {
  const { results } = await d1
    .prepare(
      'SELECT id, kind, body, name, contact, page, user_id AS userId, created_at AS createdAt, issue_url AS issueUrl FROM feedback ORDER BY created_at DESC, id DESC',
    )
    .all();
  return results;
}

/** 1件の要望を ID で返す */
async function getFeedback(d1, id) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const row = await d1
    .prepare(
      'SELECT id, kind, body, name, contact, page, user_id AS userId, created_at AS createdAt, issue_url AS issueUrl FROM feedback WHERE id = ?',
    )
    .bind(id)
    .first();
  return row ?? null;
}

/** issue 作成後の GitHub issue URL を保存する */
async function setFeedbackIssue(d1, id, url) {
  if (!Number.isSafeInteger(id) || id <= 0 || !url) return null;
  await d1.prepare('UPDATE feedback SET issue_url = ? WHERE id = ?').bind(url, id).run();
  return { id, issueUrl: url };
}

export { createFeedback, listFeedback, getFeedback, setFeedbackIssue };

/** D1 バインディングを、lib/api.js が使うデータ層インターフェースに包む */
export function openD1(d1) {
  return {
    listMenus: (userId) => listMenus(d1, userId),
    listCalendarDays: (userId) => listCalendarDays(d1, userId),
    getMenu: (id, userId) => getMenu(d1, id, userId),
    createMenu: (plan, source, userId) => createMenu(d1, plan, source, userId),
    updateMenuDay: (menuId, day, userId) => updateMenuDay(d1, menuId, day, userId),
    deleteMenu: (id, userId) => deleteMenu(d1, id, userId),
    reorderMenus: (ids, userId) => reorderMenus(d1, ids, userId),
    setItemChecked: (menuId, itemId, checked, userId) => setItemChecked(d1, menuId, itemId, checked, userId),
    getFormPrefs: (userId) => getFormPrefs(d1, userId),
    saveFormPrefs: (prefs, userId) => saveFormPrefs(d1, prefs, userId),
  };
}
