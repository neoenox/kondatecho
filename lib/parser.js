import {
  addDays,
  formatShort,
  normalizeCategory,
  normalizeDate,
  normalizeMealType,
  weekdayJa,
} from './meta.js';

export class PlanParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PlanParseError';
  }
}

const MAX_DAYS = 31;
const MAX_MEALS_PER_DAY = 10;
const MAX_INGREDIENTS = 80;
const MAX_STEPS = 40;
const MAX_TIPS = 20;
const MAX_PREP = 20;
const MAX_INPUT_CHARS = 1_000_000;
const MAX_JSON_CANDIDATE_CHARS = 512_000;
const MAX_JSON_CANDIDATES = 24;
const MAX_BRACE_STARTS = 12;
const MAX_SCAN_CHARS = 2_000_000;
const MAX_WRAPPER_DEPTH = 5;

function str(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function toMinutes(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.min(1440, Math.max(1, Math.round(value)));
  const m = String(value ?? '').match(/\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Math.round(Number(m[0]));
  return n > 0 ? Math.min(1440, n) : null;
}

function emptyRecipe() {
  return { servings: '', timeMinutes: null, ingredients: [], prep: [], steps: [], tips: [], makeAhead: '' };
}

function splitSteps(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(?:\d+\s*[.)、:]|[①-⑳]|[・•\-–])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, MAX_STEPS);
}

function stepText(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') return str(value.text ?? value.step ?? value.description);
  return '';
}

/** 文字列・文字列の配列・{text} の配列などを、短い文の配列にそろえる */
function textList(raw, limit) {
  if (raw == null) return [];
  if (typeof raw === 'string') return splitSteps(raw).slice(0, limit);
  if (!Array.isArray(raw)) return [];
  return raw.map(stepText).filter(Boolean).slice(0, limit);
}

function normalizeIngredient(item) {
  if (typeof item === 'string') {
    const name = item.trim();
    return name ? { name, quantity: '', category: 'その他' } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const name = str(item.name ?? item.item ?? item.ingredient ?? item.food ?? item['食材'] ?? item['材料']);
  if (!name) return null;
  const quantity = str(item.quantity ?? item.amount ?? item.qty ?? item['分量'] ?? item['数量']);
  const category = normalizeCategory(item.category ?? item.group ?? item['カテゴリ'] ?? '');
  return { name, quantity, category };
}

function normalizeRecipe(src, warnings) {
  const recipe = emptyRecipe();
  if (src == null) return recipe;
  if (typeof src === 'string') {
    recipe.steps = splitSteps(src);
    return recipe;
  }
  if (Array.isArray(src)) {
    recipe.steps = src.map(stepText).filter(Boolean).slice(0, MAX_STEPS);
    return recipe;
  }
  if (typeof src !== 'object') return recipe;

  recipe.servings = str(src.servings ?? src.serves ?? src.serving ?? src.portion ?? src['人数'] ?? src['分量']);
  recipe.timeMinutes = toMinutes(
    src.time_minutes ?? src.timeMinutes ?? src.minutes ?? src.time ?? src.cook_time ?? src.cookTime ?? null,
  );

  const rawIngredients = src.ingredients ?? src.ingredient ?? src.materials ?? src['材料'];
  if (Array.isArray(rawIngredients)) {
    if (rawIngredients.length > MAX_INGREDIENTS) {
      warnings.push(`材料が多すぎる料理があったため、最初の ${MAX_INGREDIENTS} 品だけを取り込みました。`);
    }
    recipe.ingredients = rawIngredients
      .slice(0, MAX_INGREDIENTS)
      .map(normalizeIngredient)
      .filter(Boolean);
  }

  recipe.prep = textList(src.prep ?? src.prepare ?? src.preparation ?? src.prep_steps ?? src['下ごしらえ'] ?? src['下準備'], MAX_PREP);

  const rawSteps = src.steps ?? src.instructions ?? src.procedure ?? src.directions ?? src['手順'] ?? src['作り方'];
  if (typeof rawSteps === 'string') {
    recipe.steps = splitSteps(rawSteps);
  } else if (Array.isArray(rawSteps)) {
    recipe.steps = rawSteps.map(stepText).filter(Boolean).slice(0, MAX_STEPS);
  }

  recipe.tips = textList(src.tips ?? src.tip ?? src.points ?? src.advice ?? src['コツ'] ?? src['ポイント'], MAX_TIPS);
  recipe.makeAhead = str(
    src.make_ahead ?? src.makeAhead ?? src.storage ?? src.keep ?? src['作り置き'] ?? src['保存'],
  ).slice(0, 300);
  return recipe;
}

function normalizeMeal(rm, dayNo, warnings) {
  if (rm == null) return null;
  if (typeof rm === 'string') {
    const name = rm.trim();
    return name ? { type: 'other', name, recipe: emptyRecipe() } : null;
  }
  if (typeof rm !== 'object') return null;

  const recipeSrc = rm.recipe ?? rm.recipe_detail ?? rm.recipeDetail ?? rm.detail ?? null;
  const name = str(
    rm.name ??
      rm.dish ??
      rm.title ??
      rm.meal_name ??
      rm.mealName ??
      (recipeSrc && typeof recipeSrc === 'object' ? recipeSrc.name : ''),
  );
  if (!name) {
    warnings.push(`${dayNo}日目に料理名のない項目があったため飛ばしました。`);
    return null;
  }
  const type = normalizeMealType(rm.type ?? rm.meal ?? rm.meal_type ?? rm.mealType ?? rm.slot ?? '');
  return { type, name, recipe: normalizeRecipe(recipeSrc, warnings) };
}

function mealsFromDay(rd) {
  if (Array.isArray(rd.meals)) return rd.meals;
  if (rd.meals && typeof rd.meals === 'object') {
    return Object.entries(rd.meals).map(([key, value]) => {
      if (value && typeof value === 'object') return { ...value, type: value.type ?? key };
      return { type: key, name: str(value) };
    });
  }
  const out = [];
  for (const key of ['breakfast', 'lunch', 'dinner']) {
    if (rd[key] != null) {
      out.push(typeof rd[key] === 'object' ? { ...rd[key], type: rd[key].type ?? key } : { type: key, name: str(rd[key]) });
    }
  }
  return out;
}

const WRAPPER_KEYS = ['meal_plan', 'mealPlan', 'menu', 'plan', 'data', 'result', '献立', '献立表'];
const DAY_KEYS = ['day', 'one_day', 'oneDay', 'single_day', 'singleDay', '日'];

/** 1日分だけの返答（{meals:[...]} / {day:{...}} / {breakfast:...}）を見つける */
function findDayRoot(value, depth = 0) {
  if (depth > MAX_WRAPPER_DEPTH) return null;
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    // 料理（meals）の配列だけが返ってきた場合
    const looksLikeMeals = value.some(
      (item) => item && typeof item === 'object' && (item.name != null || item.dish != null || item.title != null),
    );
    return looksLikeMeals ? { meals: value } : null;
  }
  if (Array.isArray(value.days)) return value;
  if (Array.isArray(value.meals) || (value.meals && typeof value.meals === 'object')) return value;
  for (const key of DAY_KEYS) {
    const inner = value[key];
    if (inner && typeof inner === 'object') {
      const found = findDayRoot(inner, depth + 1);
      if (found) return found;
    }
  }
  for (const key of WRAPPER_KEYS) {
    const inner = value[key];
    if (inner && typeof inner === 'object') {
      const found = findDayRoot(inner, depth + 1);
      if (found) return found;
    }
  }
  if (['breakfast', 'lunch', 'dinner'].some((key) => value[key] != null)) return value;
  return null;
}

/** ChatGPTの返答が {days:[...]} を直接持つか、既知のキーで包まれていれば中身の献立を返す */
function findPlanRoot(value, depth = 0) {
  if (depth > MAX_WRAPPER_DEPTH) return null;
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    if (!value.length) return null;
    const looksLikeDays = value.some((d) => d && typeof d === 'object' && (Array.isArray(d.meals) || d.meals && typeof d.meals === 'object'));
    return looksLikeDays ? { days: value } : null;
  }
  if (Array.isArray(value.days)) return value;
  for (const key of WRAPPER_KEYS) {
    const inner = value[key];
    if (inner && typeof inner === 'object') {
      const root = findPlanRoot(inner, depth + 1);
      if (root) {
        return {
          ...root,
          title: root.title ?? (inner.title || value.title),
          start_date: root.start_date ?? root.startDate ?? inner.start_date ?? inner.startDate ?? value.start_date ?? value.startDate,
        };
      }
    }
  }
  return null;
}

function matchBrace(text, start, budget) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    if (--budget.remaining < 0) return -1;
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function tryParse(candidate) {  if (!candidate) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch {
    // 末尾のカンマだけなら救済して再挑戦する
  }
  const repaired = candidate.replace(/,\s*([}\]])/g, '$1');
  if (repaired !== candidate) {
    try {
      return { ok: true, value: JSON.parse(repaired) };
    } catch {
      // fallthrough
    }
  }
  return { ok: false };
}

/**
 * ChatGPTの返答（説明文やコードブロック付き）から献立JSONを取り出す。
 * allowDay を true にすると、1日分だけの返答（meals の配列や day 1つ）も受け付ける。
 */
export function extractJson(text, { allowDay = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new PlanParseError('テキストが空です。ChatGPTの返答を貼り付けてください。');
  }
  const src = text.trim();
  if (src.length > MAX_INPUT_CHARS) {
    throw new PlanParseError('テキストが大きすぎます。');
  }
  const candidates = [];
  const seen = new Set();
  const add = (c) => {
    const v = String(c ?? '').trim();
    if (!v || seen.has(v) || v.length > MAX_JSON_CANDIDATE_CHARS) return;
    if (candidates.length >= MAX_JSON_CANDIDATES) return;
    seen.add(v);
    candidates.push(v);
  };

  const fenceRe = /```(?:json|JSON|javascript|js)?\s*\r?\n?([\s\S]*?)```/g;
  for (const m of src.matchAll(fenceRe)) add(m[1]);

  add(src);

  const starts = [];
  for (let i = 0; i < src.length && starts.length < MAX_BRACE_STARTS; i++) {
    if (src[i] === '{') starts.push(i);
  }
  const budget = { remaining: MAX_SCAN_CHARS };
  for (const start of starts) {
    const end = matchBrace(src, start, budget);
    if (end === -1) break;
    add(src.slice(start, end + 1));
  }

  let otherObject = null;
  let emptyPlan = null;
  let dayCandidate = null;
  for (const candidate of candidates) {
    const parsed = tryParse(candidate);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') continue;
    const root = findPlanRoot(parsed.value);
    if (root) {
      // days が空の JSON（例文など）は後回しにし、実際の献立を優先して探す
      if (Array.isArray(root.days) && root.days.length > 0) return parsed.value;
      if (!emptyPlan) emptyPlan = parsed.value;
      continue;
    }
    if (allowDay) {
      const dayRoot = findDayRoot(parsed.value);
      if (dayRoot) {
        const mealCount = Array.isArray(dayRoot.meals)
          ? dayRoot.meals.length
          : Object.keys(dayRoot.meals ?? {}).length;
        const hasSlots = ['breakfast', 'lunch', 'dinner'].some((key) => dayRoot[key] != null);
        if (mealCount > 0 || hasSlots) return parsed.value;
        if (!dayCandidate) dayCandidate = parsed.value;
      }
    }
    if (!otherObject) otherObject = parsed.value;
  }

  if (emptyPlan) return emptyPlan;
  if (dayCandidate) return dayCandidate;
  if (otherObject) {
    throw new PlanParseError(
      'JSONは見つかりましたが、献立の「days」が含まれていませんでした。プロンプトの出力形式を確認してください。',
    );
  }
  throw new PlanParseError(
    '返答からJSONを読み取れませんでした。ChatGPTの返答を、```json のコードブロックごと貼り付けてください。',
  );
}

/**
 * さまざまな表記の献立データを、保存用の形にそろえる。
 * 入力はプロンプトの snake_case でも、保存済みの camelCase でもよい。
 * @returns {{ plan: { title: string, startDate: string|null, days: Array }, warnings: string[] }}
 */
export function normalizePlan(raw, defaults = {}) {
  const warnings = [];
  if (!raw || typeof raw !== 'object') {
    throw new PlanParseError('献立データを読み取れませんでした。');
  }
  const root = findPlanRoot(raw);
  if (!root) {
    throw new PlanParseError('JSONは見つかりましたが、献立の「days」が含まれていませんでした。');
  }
  let rawDays = root.days;
  if (!Array.isArray(rawDays) || rawDays.length === 0) {
    throw new PlanParseError('献立データに days（日ごとの献立）がありません。');
  }
  if (rawDays.length > MAX_DAYS) {
    warnings.push(`日数が多すぎるため、最初の ${MAX_DAYS} 日分だけを取り込みました。`);
    rawDays = rawDays.slice(0, MAX_DAYS);
  }

  const dayDate = (rd) =>
    rd && typeof rd === 'object' ? normalizeDate(rd.date ?? rd.day_date ?? rd.dayDate) : null;

  let startDate = normalizeDate(root.start_date ?? root.startDate ?? root.date ?? defaults.startDate);
  if (!startDate) {
    const firstWithDate = rawDays.find((rd) => dayDate(rd));
    if (firstWithDate) startDate = dayDate(firstWithDate);
  }

  const days = [];
  rawDays.forEach((rd, di) => {
    if (!rd || typeof rd !== 'object') {
      warnings.push(`${di + 1}日目は読み取れなかったため飛ばしました。`);
      return;
    }
    let date = dayDate(rd);
    if (!date && startDate) date = addDays(startDate, di);
    const labelRaw = str(rd.day_label ?? rd.dayLabel ?? rd.label ?? rd.weekday);
    const dayLabel = labelRaw || (date ? weekdayJa(date) : `${di + 1}日目`);

    const meals = [];
    for (const rm of mealsFromDay(rd)) {
      if (meals.length >= MAX_MEALS_PER_DAY) {
        warnings.push(`${di + 1}日目の料理が多すぎるため、一部を省略しました。`);
        break;
      }
      const meal = normalizeMeal(rm, di + 1, warnings);
      if (meal) meals.push(meal);
    }
    if (!meals.length) {
      warnings.push(`${di + 1}日目（${date ? formatShort(date) : dayLabel}）の料理がありませんでした。`);
    }
    meals.sort((a, b) => mealOrder(a.type) - mealOrder(b.type));
    days.push({ date: date ?? null, dayLabel, meals });
  });

  if (!days.length) {
    throw new PlanParseError('献立データに取り込める日がありませんでした。');
  }

  const title =
    str(root.title ?? root.name ?? root.planTitle ?? root.plan_title).slice(0, 120) ||
    (startDate ? `${formatShort(startDate)}からの献立` : '献立');

  return { plan: { title, startDate: startDate ?? null, days }, warnings };
}

function mealOrder(type) {
  return { breakfast: 0, lunch: 1, dinner: 2 }[type] ?? 3;
}

/** ChatGPTの返答テキスト → 正規化済みの献立 */
export function parseChatGPTResponse(text, defaults = {}) {
  const value = extractJson(text);
  return normalizePlan(value, defaults);
}

function finishDay(day, target, fallbackLabel) {
  const date = target ?? day.date ?? null;
  const label = target ? fallbackLabel || weekdayJa(target) : day.dayLabel || fallbackLabel;
  return { date, dayLabel: label || day.dayLabel || '', meals: day.meals };
}

/**
 * 1日分だけの返答を読み取る。次のどれでも受け付ける。
 * - { meals: [...] } / { day: {...} } / { breakfast: ..., lunch: ... }（1日分）
 * - { days: [1日分] }（新しい献立と同じ形）
 * - { days: [...複数日...] }（対象の日付を含む日だけを使う）
 * @param {string} text
 * @param {{ date?: string, dayLabel?: string, startDate?: string }} defaults
 * @returns {{ day: { date: string|null, dayLabel: string, meals: Array }, warnings: string[] }}
 */
export function parseDayResponse(text, defaults = {}) {
  const target = normalizeDate(defaults.date);
  const fallbackLabel = str(defaults.dayLabel);

  const extractDefaults = { ...defaults, startDate: target ?? defaults.startDate };
  const value = extractJson(text, { allowDay: true });

  if (value && Array.isArray(value.days)) {
    const { plan, warnings } = normalizePlan(value, extractDefaults);
    let day = null;
    if (target) {
      day = plan.days.find((candidate) => candidate.date === target) ?? null;
      // 1日分だけの返答で日付が書かれていないときは、対象の日として扱う
      if (!day && plan.days.length === 1 && !plan.days[0].date) day = plan.days[0];
    } else if (plan.days.length === 1) {
      day = plan.days[0];
    }
    if (!day) {
      throw new PlanParseError(
        target
          ? `返答に ${defaults.date} の献立がありませんでした。この日の日付を含むJSONを貼り付けてください。`
          : '返答から1日分の献立を読み取れませんでした。',
      );
    }
    return { day: finishDay(day, target, fallbackLabel), warnings };
  }

  const dayRoot = findDayRoot(value) ?? value;
  if (!dayRoot || typeof dayRoot !== 'object' || Array.isArray(dayRoot)) {
    throw new PlanParseError('返答から1日分の献立を読み取れませんでした。');
  }
  const synthetic = {
    days: [{ ...dayRoot, date: dayRoot.date ?? target ?? null }],
    ...(target ? { start_date: target } : {}),
  };
  const { plan, warnings } = normalizePlan(synthetic, extractDefaults);
  return { day: finishDay(plan.days[0], target, fallbackLabel), warnings };
}
