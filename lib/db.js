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
  db.exec(`
    CREATE TABLE IF NOT EXISTS menus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      start_date TEXT,
      source TEXT NOT NULL DEFAULT 'chatgpt',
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
    CREATE INDEX IF NOT EXISTS idx_days_menu ON days(menu_id);
    CREATE INDEX IF NOT EXISTS idx_meals_day ON meals(day_id);
    CREATE INDEX IF NOT EXISTS idx_items_menu ON shopping_items(menu_id);
  `);
  return db;
}

export function listMenus(db) {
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
       ORDER BY m.created_at DESC, m.id DESC`,
    )
    .all()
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

export function getMenu(db, id) {
  const menu = db
    .prepare('SELECT id, title, start_date AS startDate, source, created_at AS createdAt FROM menus WHERE id = ?')
    .get(id);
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

/** 正規化済みの献立を保存し、保存後の献立（id付き）を返す */
export function createMenu(db, plan, source = 'chatgpt') {
  const createdAt = new Date().toISOString();
  let menuId;
  db.exec('BEGIN');
  try {
    const info = db
      .prepare('INSERT INTO menus (title, start_date, source, created_at) VALUES (?, ?, ?, ?)')
      .run(plan.title, plan.startDate ?? null, source, createdAt);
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

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return getMenu(db, menuId);
}

export function deleteMenu(db, id) {
  const info = db.prepare('DELETE FROM menus WHERE id = ?').run(id);
  return Number(info.changes) > 0;
}

export function setItemChecked(db, menuId, itemId, checked) {
  const info = db
    .prepare('UPDATE shopping_items SET checked = ? WHERE id = ? AND menu_id = ?')
    .run(checked ? 1 : 0, itemId, menuId);
  if (Number(info.changes) === 0) return null;
  return { id: itemId, checked: Boolean(checked) };
}
