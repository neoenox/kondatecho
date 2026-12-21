import { categoryIndex, normalizeCategory } from './meta.js';

function nonNumeric(raw) {
  return { amount: null, unit: '', factor: 1, raw };
}

function toNumber(part) {
  if (part.includes('と')) {
    const [whole, frac] = part.split('と');
    const [n, d] = frac.split('/').map(Number);
    if (!d) {
      return null;
    }
    return Number(whole) + n / d;
  }
  if (part.includes('/')) {
    const [n, d] = part.split('/').map(Number);
    return d ? n / d : null;
  }
  const n = Number(part);
  return Number.isFinite(n) ? n : null;
}

function normalizeUnit(rawUnit) {
  const key = rawUnit.toLowerCase();
  switch (key) {
    case 'kg':
      return { unit: 'g', factor: 1000 };
    case 'mg':
      return { unit: 'g', factor: 0.001 };
    case 'g':
      return { unit: 'g', factor: 1 };
    case 'l':
    case 'ℓ':
      return { unit: 'ml', factor: 1000 };
    case 'dl':
      return { unit: 'ml', factor: 100 };
    case 'ml':
    case 'cc':
      return { unit: 'ml', factor: 1 };
    default:
      return { unit: rawUnit, factor: 1 };
  }
}

/**
 * 「200g」「1/2個」「大さじ1」「1と1/2個」などを数値＋単位に分解する。
 * 分解できない「適量」「少々」「2〜3個」などは amount: null のまま raw を保持する。
 * kg は g、L は ml に換算し、factor に倍率を入れる。
 */
export function parseQuantity(input) {
  const original = String(input ?? '').trim();
  if (!original) return nonNumeric('');
  const s = original.normalize('NFKC').replace(/\s+/g, '');

  // 単位が先に来るもの: 大さじ1 / 小さじ1.5 / カップ2
  let m = s.match(/^(大さじ|小さじ|カップ)(\d+と\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)$/);
  if (m) {
    const amount = toNumber(m[2]);
    if (amount == null) {
      return nonNumeric(original);
    }
    return { amount, unit: m[1], factor: 1, raw: original };
  }

  // 数値が先に来るもの: 200g / 1/2個 / 1と1/2個 / 2枚
  m = s.match(/^(\d+と\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)([\p{L}]+)$/u);
  if (m) {
    if (m[2].length > 4) {
      return nonNumeric(original);
    }
    const amount = toNumber(m[1]);
    if (amount == null) {
      return nonNumeric(original);
    }
    return { amount, ...normalizeUnit(m[2]), raw: original };
  }

  // 単位なしの数値
  m = s.match(/^(\d+と\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)$/);
  if (m) {
    const amount = toNumber(m[1]);
    if (amount != null) {
      return { amount, unit: '', factor: 1, raw: original };
    }
  }

  return nonNumeric(original);
}

const FRACTIONS = [
  [0.25, '1/4'],
  [0.33, '1/3'],
  [0.5, '1/2'],
  [0.67, '2/3'],
  [0.75, '3/4'],
];

/** 分量の数値を表示用に整える（g・ml は小数、個数などは 1/2 などの分数表記にする） */
function formatAmount(n, unit = '') {
  // 浮動小数点の誤差を避けるため、toFixed で丸めてから数値に戻す
  const rounded = Number(n.toFixed(2));
  if (rounded === 0) return '0';
  if (unit === 'g' || unit === 'ml') return String(rounded);
  const whole = Math.floor(rounded);
  const rem = Number((rounded - whole).toFixed(2));
  const frac = FRACTIONS.find(([v]) => Math.abs(v - rem) < 0.006);
  if (frac) return whole > 0 ? `${whole}と${frac[1]}` : frac[1];
  return String(rounded);
}

/**
 * 全料理の材料を集約して買い物リストを作る。
 * 同じ材料名は1行にまとめ、同じ単位の分量は合算する（200g + 300g → 500g）。
 * 合算できない表記（適量・少々など）は重複を除いて「 + 」で並べる。
 */
export function aggregateShopping(meals = []) {
  const entries = new Map();

  for (const meal of meals ?? []) {
    const ingredients = meal?.recipe?.ingredients;
    if (!Array.isArray(ingredients)) continue;
    for (const ing of ingredients) {
      if (!ing || typeof ing !== 'object') continue;
      const name = String(ing.name ?? '')
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ');
      if (!name) continue;

      let entry = entries.get(name);
      if (!entry) {
        entry = { name, category: 'その他', order: entries.size, sums: new Map(), raws: [] };
        entries.set(name, entry);
      }
      const cat = normalizeCategory(ing.category);
      if (entry.category === 'その他' && cat !== 'その他') entry.category = cat;

      const q = parseQuantity(ing.quantity);
      if (q.amount != null) {
        const base = q.amount * q.factor;
        const prev = entry.sums.get(q.unit) ?? 0;
        entry.sums.set(q.unit, Number((prev + base).toFixed(6)));
      } else if (q.raw && !entry.raws.includes(q.raw)) {
        entry.raws.push(q.raw);
      }
    }
  }

  const items = [...entries.values()].map((entry) => {
    const parts = [];
    for (const [unit, base] of entry.sums) {
      const prefixUnit = unit === '大さじ' || unit === '小さじ' || unit === 'カップ';
      parts.push(prefixUnit ? `${unit}${formatAmount(base, unit)}` : `${formatAmount(base, unit)}${unit}`);
    }
    for (const raw of entry.raws) parts.push(raw);
    return {
      name: entry.name,
      quantity: parts.join(' + '),
      category: entry.category,
      order: entry.order,
    };
  });

  items.sort((a, b) => categoryIndex(a.category) - categoryIndex(b.category) || a.order - b.order);

  return items.map(({ name, quantity, category }) => ({ name, quantity, category }));
}
