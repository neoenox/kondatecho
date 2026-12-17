// 「新しい献立を作る」フォームの入力内容（前回の条件）の検証

const MEAL_TYPES = ['breakfast', 'lunch', 'dinner'];
const MAX_DAYS = 14;
const MAX_SERVINGS = 10;
const MAX_NOTES_LENGTH = 600;

/** 保存用の入力内容を検証して整える。不正なら null を返す。 */
export function normalizeFormPrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.meals)) return null;
  const meals = MEAL_TYPES.filter((type) => raw.meals.includes(type));
  if (meals.length === 0) return null;
  const days = Number(raw.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return null;
  const servings = Number(raw.servings);
  if (!Number.isInteger(servings) || servings < 1 || servings > MAX_SERVINGS) return null;
  const notes = raw.notes ?? '';
  if (typeof notes !== 'string' || notes.length > MAX_NOTES_LENGTH) return null;
  return { meals, days, servings, notes };
}
