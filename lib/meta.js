// 献立・レシピ・買い物リストで共有する定数と正規化ヘルパー

export const CATEGORIES = [
  '野菜・果物',
  '肉・魚',
  '乳製品・卵',
  '主食・穀物',
  '乾物・大豆製品',
  '調味料・油',
  '冷凍・加工食品',
  'その他',
];

const CATEGORY_RULES = [
  [/野菜|果物|フルーツ|きのこ|茸|果菜/, '野菜・果物'],
  [/肉|魚|海鮮|鮮魚|シーフード/, '肉・魚'],
  [/乳製品|乳|卵|たまご|玉子|チーズ|バター|ヨーグルト|牛乳|生クリーム/, '乳製品・卵'],
  [/主食|穀物|ご飯|米|パン|麺|パスタ|うどん|そば|シリアル|オートミール|粉/, '主食・穀物'],
  [/乾物|大豆|豆|海藻|のり|海苔|昆布|わかめ|ひじき|豆腐|納豆|油揚げ|高野|春雨|切り干し/, '乾物・大豆製品'],
  [/調味|油|ソース|たれ|タレ|スパイス|香辛料|味噌|みそ|醤油|しょうゆ|みりん|酢|塩|砂糖|こしょう|胡椒|ケチャップ|マヨ|だし|コンソメ|酒/, '調味料・油'],
  [/冷凍|加工|練り|缶詰|缶|ハム|ベーコン|ソーセージ|ウインナー|ちくわ|かまぼこ|ツナ|こんにゃく|しらたき/, '冷凍・加工食品'],
];

/** 表記ゆれのあるカテゴリ名を正規の8カテゴリに寄せる */
export function normalizeCategory(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return 'その他';
  const compact = raw.normalize('NFKC').replace(/\s+/g, '').replace(/[･•]/g, '・');
  if (CATEGORIES.includes(compact)) return compact;
  if (/^(その他|他|etc\.?|other)$/i.test(compact)) return 'その他';
  for (const [re, cat] of CATEGORY_RULES) {
    if (re.test(compact)) return cat;
  }
  return 'その他';
}

export function categoryIndex(category) {
  const i = CATEGORIES.indexOf(category);
  return i === -1 ? CATEGORIES.length : i;
}

export const MEAL_ORDER = { breakfast: 0, lunch: 1, dinner: 2, other: 3 };

export const STANDARD_MEAL_TYPES = ['breakfast', 'lunch', 'dinner'];
export const MEAL_LABELS_JA = { breakfast: '朝食', lunch: '昼食', dinner: '夕食' };

/**
 * 作る食事の選択（['lunch'] など）を正規化する。
 * 未指定・空・不正な値だけのときは従来どおり朝食・昼食・夕食の3食にする。
 */
export function normalizeMealSelection(value) {
  if (!Array.isArray(value)) return [...STANDARD_MEAL_TYPES];
  const set = new Set(value.map((item) => (STANDARD_MEAL_TYPES.includes(item) ? item : normalizeMealType(item))));
  const picked = STANDARD_MEAL_TYPES.filter((type) => set.has(type));
  return picked.length > 0 ? picked : [...STANDARD_MEAL_TYPES];
}

/** 朝食/breakfast などの表記を breakfast / lunch / dinner / other にそろえる */
export function normalizeMealType(input) {
  const s = String(input ?? '').normalize('NFKC').trim().toLowerCase();
  if (!s) return 'other';
  if (/^(breakfast|b|morning)$/.test(s) || /朝(食|ごはん|ご飯|飯|マ)?/.test(s)) return 'breakfast';
  if (/^(lunch|l|midday)$/.test(s) || /昼(食|ごはん|ご飯|飯)|ランチ/.test(s)) return 'lunch';
  if (/^(dinner|d|supper|evening)$/.test(s) || /夕(食|ごはん|ご飯|飯)|晩(食|ごはん|ご飯|飯)|夜(食|ごはん|ご飯|飯)|ディナー/.test(s)) return 'dinner';
  return 'other';
}

export function normalizeDate(value) {
  if (value == null) return null;
  const s = String(value).normalize('NFKC').trim();
  const m = s.match(/^(\d{4})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

const WEEKDAYS_JA = ['日', '月', '火', '水', '木', '金', '土'];

export function weekdayJa(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return WEEKDAYS_JA[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/** '2026-12-16' → '12/16' */
export function formatShort(dateStr) {
  const [, m, d] = dateStr.split('-').map(Number);
  return `${m}/${d}`;
}

export function todayISO(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
