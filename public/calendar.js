// 献立カレンダーの月計算・日付整理（DOM なし）

/** YYYY-MM-DD を検証して { year, month, day } にする。不正な日付は null */
export function parseISODate(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return null;
  return { year, month, day };
}

export function formatISODate(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** 月を delta か月ぶん進める（負の数なら戻す）。年をまたいでも正しく計算する */
export function shiftMonth(year, month, delta) {
  const index = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(index / 12);
  const nextMonth = ((index % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth };
}

/**
 * 月表示カレンダーのマスを作る（日曜始まり）。
 * 月の前後の日は inMonth: false で埋め、週の途中で切れないようにする。
 */
export function calendarCells(year, month) {
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const totalCells = Math.ceil((firstDow + daysInMonth) / 7) * 7;
  const cells = [];
  for (let i = 0; i < totalCells; i++) {
    const dayOffset = i - firstDow + 1;
    if (dayOffset >= 1 && dayOffset <= daysInMonth) {
      cells.push({ date: formatISODate(year, month, dayOffset), day: dayOffset, inMonth: true });
    } else {
      const d = new Date(Date.UTC(year, month - 1, dayOffset));
      cells.push({
        date: formatISODate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()),
        day: d.getUTCDate(),
        inMonth: false,
      });
    }
  }
  return cells;
}

/** 日付つきの献立を YYYY-MM-DD → { day, index } に対応づける。同じ日付は最初の1件を使う */
export function mapDaysByDate(days) {
  const map = new Map();
  if (!Array.isArray(days)) return map;
  days.forEach((day, index) => {
    if (!day || typeof day !== 'object') return;
    const parsed = parseISODate(day.date);
    if (!parsed) return;
    const key = formatISODate(parsed.year, parsed.month, parsed.day);
    if (!map.has(key)) map.set(key, { day, index });
  });
  return map;
}

/** 日付つきの献立を YYYY-MM-DD → エントリの配列に対応づける。同じ日付の複数献立はすべて残す */
export function groupDaysByDate(days) {
  const map = new Map();
  if (!Array.isArray(days)) return map;
  for (const entry of days) {
    if (!entry || typeof entry !== 'object') continue;
    const parsed = parseISODate(entry.date);
    if (!parsed) continue;
    const key = formatISODate(parsed.year, parsed.month, parsed.day);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  }
  return map;
}

/** YYYY-MM-DD の日付に一致する献立を返す。表示側（groupDaysByDate）と同じく日付を正規化してから比べる */
export function calendarEntriesForDate(days, date) {
  const parsed = parseISODate(date);
  if (!parsed) return [];
  const key = formatISODate(parsed.year, parsed.month, parsed.day);
  return groupDaysByDate(days).get(key) ?? [];
}

/** カレンダーで最初に開く月。献立の最初の日付があればその月、なければ now の月 */
export function initialMonth(days, now = new Date()) {
  if (Array.isArray(days)) {
    for (const day of days) {
      const parsed = parseISODate(day && day.date);
      if (parsed) return { year: parsed.year, month: parsed.month };
    }
  }
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}
