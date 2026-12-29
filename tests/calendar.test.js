import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { createApp } from '../server.js';
import { createApiHandler } from '../lib/api.js';
import { createMenu, listCalendarDays, openDb } from '../lib/db.js';
import { openD1 } from '../lib/db-d1.js';
import { sha256Hex } from '../lib/auth.js';
import worker from '../worker.js';
import {
  calendarCells,
  calendarEntriesForDate,
  formatISODate,
  groupDaysByDate,
  initialMonth,
  mapDaysByDate,
  parseISODate,
  shiftMonth,
} from '../public/calendar.js';

test('parseISODate: 正しい日付だけを受け付ける', () => {
  assert.deepEqual(parseISODate('2026-12-16'), { year: 2026, month: 12, day: 16 });
  assert.deepEqual(parseISODate(' 2024-02-29 '), { year: 2024, month: 2, day: 29 });
  assert.equal(parseISODate('2026-02-29'), null);
  assert.equal(parseISODate('2026-13-01'), null);
  assert.equal(parseISODate('2026-00-10'), null);
  assert.equal(parseISODate('2026-1-5'), null);
  assert.equal(parseISODate(''), null);
  assert.equal(parseISODate(null), null);
  assert.equal(parseISODate(20261216), null);
});

test('formatISODate: 0 埋めした YYYY-MM-DD を返す', () => {
  assert.equal(formatISODate(2026, 1, 5), '2026-01-05');
  assert.equal(formatISODate(2026, 12, 31), '2026-12-31');
});

test('shiftMonth: 年をまたいで前後に移動できる', () => {
  assert.deepEqual(shiftMonth(2026, 12, 1), { year: 2027, month: 1 });
  assert.deepEqual(shiftMonth(2026, 1, -1), { year: 2025, month: 12 });
  assert.deepEqual(shiftMonth(2026, 6, 0), { year: 2026, month: 6 });
  assert.deepEqual(shiftMonth(2026, 3, -14), { year: 2025, month: 1 });
  assert.deepEqual(shiftMonth(2026, 11, 14), { year: 2028, month: 1 });
});

test('calendarCells: 2026年12月は日曜始まりで5週・35マスになる', () => {
  const cells = calendarCells(2026, 12);
  assert.equal(cells.length, 35);
  // 2026-12-01 は火曜なので、先頭は日曜の 2026-11-29
  assert.equal(cells[0].date, '2026-11-29');
  assert.equal(cells[0].inMonth, false);
  assert.equal(cells[2].date, '2026-12-01');
  assert.equal(cells[2].day, 1);
  assert.equal(cells[2].inMonth, true);
  assert.equal(cells[32].date, '2026-12-31');
  assert.equal(cells[32].inMonth, true);
  assert.equal(cells[34].date, '2027-01-02');
  assert.equal(cells[34].inMonth, false);
  assert.equal(cells.filter((c) => c.inMonth).length, 31);
});

test('calendarCells: 2026年2月は4週・28マス、うるう年の2月は5週になる', () => {
  const feb2026 = calendarCells(2026, 2);
  assert.equal(feb2026.length, 28);
  assert.equal(feb2026[0].date, '2026-02-01');
  assert.equal(feb2026[0].inMonth, true);
  assert.equal(feb2026[27].date, '2026-02-28');
  assert.equal(feb2026.every((c) => c.inMonth), true);

  const feb2024 = calendarCells(2024, 2);
  assert.equal(feb2024.length, 35);
  assert.equal(feb2024.filter((c) => c.inMonth).length, 29);
  assert.equal(feb2024.some((c) => c.date === '2024-02-29'), true);
});

test('mapDaysByDate: 日付つきの献立だけを index つきで対応づける', () => {
  const days = [
    { date: null, meals: [{ type: 'dinner', name: 'A' }] },
    { date: '2026-12-16', meals: [{ type: 'dinner', name: 'B' }] },
    { date: 'bad', meals: [] },
    { date: '2026-12-17', meals: [{ type: 'lunch', name: 'C' }] },
    { date: '2026-12-16', meals: [{ type: 'dinner', name: 'D' }] },
  ];
  const map = mapDaysByDate(days);
  assert.equal(map.size, 2);
  assert.equal(map.get('2026-12-16').index, 1);
  assert.equal(map.get('2026-12-16').day.meals[0].name, 'B');
  assert.equal(map.get('2026-12-17').index, 3);
  assert.equal(map.has('2026-12-18'), false);
});

test('mapDaysByDate: 配列でない入力でも空の Map を返す', () => {
  assert.equal(mapDaysByDate(null).size, 0);
  assert.equal(mapDaysByDate(undefined).size, 0);
});

test('initialMonth: 最初の日付の月、日付がなければ now の月を使う', () => {
  const now = new Date(2026, 11, 28);
  assert.deepEqual(initialMonth([{ date: null }, { date: '2027-03-02' }, { date: '2027-04-01' }], now), {
    year: 2027,
    month: 3,
  });
  assert.deepEqual(initialMonth([{ date: null }], now), { year: 2026, month: 12 });
  assert.deepEqual(initialMonth([], now), { year: 2026, month: 12 });
});

test('groupDaysByDate: 同じ日付の複数献立をすべて残し、不正な日付は無視する', () => {
  const entries = [
    { menuId: 1, id: 10, date: '2026-12-16', meals: [{ type: 'dinner', name: 'カレー' }] },
    { menuId: 2, id: 20, date: '2026-12-16', meals: [{ type: 'lunch', name: 'うどん' }] },
    { menuId: 1, id: 11, date: null, meals: [] },
    { menuId: 1, id: 12, date: '2026-13-01', meals: [] },
    { menuId: 1, id: 13, date: '2026-12-17', meals: [] },
  ];
  const map = groupDaysByDate(entries);
  assert.equal(map.size, 2);
  assert.equal(map.get('2026-12-16').length, 2);
  assert.equal(map.get('2026-12-16')[0].meals[0].name, 'カレー');
  assert.equal(map.get('2026-12-16')[1].meals[0].name, 'うどん');
  assert.equal(map.get('2026-12-17').length, 1);
  assert.equal(groupDaysByDate(null).size, 0);
});

test('calendarEntriesForDate: 表示と同じく日付を正規化して、同日の複数献立をすべて返す', () => {
  const entries = [
    { menuId: 1, id: 10, date: '2026-12-16', meals: [{ type: 'dinner', name: 'カレー' }] },
    { menuId: 2, id: 20, date: ' 2026-12-16 ', meals: [{ type: 'lunch', name: 'うどん' }] },
    { menuId: 1, id: 11, date: '2026-12-17', meals: [] },
    { menuId: 1, id: 12, date: null, meals: [] },
  ];
  const found = calendarEntriesForDate(entries, '2026-12-16');
  assert.deepEqual(found.map((entry) => entry.id), [10, 20]);
  assert.deepEqual(calendarEntriesForDate(entries, '2026-12-17').map((entry) => entry.id), [11]);
  assert.deepEqual(calendarEntriesForDate(entries, '2026-12-18'), []);
  assert.deepEqual(calendarEntriesForDate(entries, 'bad'), []);
  assert.deepEqual(calendarEntriesForDate(null, '2026-12-16'), []);
});

function miniPlan(title, startDate, dates) {
  return {
    title,
    startDate,
    days: dates.map((date, i) => ({
      date,
      dayLabel: `日${i + 1}`,
      meals: [{ type: 'dinner', name: `${title}の料理${i + 1}`, recipe: { servings: '2人分' } }],
    })),
  };
}

// D1 の prepare().bind().all() だけを持つ、テスト用の薄い D1 もどき
function makeD1(sqlite) {
  const makeStatement = (sql) => {
    const statement = {
      args: [],
      bind(...args) {
        statement.args = args;
        return statement;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...statement.args) };
      },
      async first() {
        return sqlite.prepare(sql).get(...statement.args) ?? null;
      },
      async run() {
        const info = sqlite.prepare(sql).run(...statement.args);
        return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
      },
    };
    return statement;
  };
  return { prepare: makeStatement, batch: async (statements) => Promise.all(statements.map((s) => s.run())) };
}

test('listCalendarDays: 利用者の全献立表の日付をまとめて返し、他の利用者の献立は含めない', async () => {
  const sqlite = openDb(':memory:');
  try {
    createMenu(sqlite, miniPlan('A', '2026-11-30', ['2026-11-30', '2026-12-01']), 'api', 1);
    createMenu(sqlite, miniPlan('B', '2026-12-01', ['2026-12-01', '2027-01-05']), 'api', 1);
    createMenu(sqlite, miniPlan('C', '2026-10-10', ['2026-10-10']), 'api', 2);
    createMenu(sqlite, miniPlan('D', '2026-09-09', ['2026-09-09']), 'api', null);

    const user1 = listCalendarDays(sqlite, 1);
    assert.equal(user1.length, 4);
    // 一覧と同じ並び（新しく保存した献立が先）で返る
    assert.deepEqual(user1.map((d) => d.date), ['2026-12-01', '2027-01-05', '2026-11-30', '2026-12-01']);
    assert.deepEqual(user1.map((d) => d.menuTitle), ['B', 'B', 'A', 'A']);
    assert.equal(user1[0].meals.length, 1);
    assert.equal(user1[0].meals[0].name, 'Bの料理1');
    assert.equal(user1[0].meals[0].recipe, undefined);
    assert.ok(user1.every((d) => d.menuId && d.id && d.date));

    const user2 = listCalendarDays(sqlite, 2);
    assert.deepEqual(user2.map((d) => d.menuTitle), ['C']);
    assert.deepEqual(user2.map((d) => d.date), ['2026-10-10']);

    const local = listCalendarDays(sqlite, null);
    assert.deepEqual(local.map((d) => d.menuTitle), ['D']);
  } finally {
    sqlite.close();
  }
});

test('D1版 listCalendarDays: 利用者ごとの献立だけを返す', async () => {
  const sqlite = openDb(':memory:');
  try {
    createMenu(sqlite, miniPlan('A', '2026-12-16', ['2026-12-16']), 'api', 1);
    createMenu(sqlite, miniPlan('B', '2026-12-17', ['2026-12-17']), 'api', 2);
    const db = openD1(makeD1(sqlite));
    const user1 = await db.listCalendarDays(1);
    assert.deepEqual(user1.map((d) => d.date), ['2026-12-16']);
    assert.equal(user1[0].menuTitle, 'A');
    assert.equal(user1[0].meals[0].name, 'Aの料理1');
    const user2 = await db.listCalendarDays(2);
    assert.deepEqual(user2.map((d) => d.date), ['2026-12-17']);
  } finally {
    sqlite.close();
  }
});

test('API: GET /api/calendar はログイン中の利用者IDで全献立の日付を返す', async () => {
  let seenUserId;
  const handle = createApiHandler({
    db: {
      listCalendarDays: async (userId) => {
        seenUserId = userId;
        return [{ menuId: 1, menuTitle: 'A', id: 10, date: '2026-12-16', dayLabel: '水', meals: [] }];
      },
    },
  });
  const res = await handle({ method: 'GET', path: '/api/calendar', readJson: async () => ({}), userId: 7 });
  assert.equal(res.status, 200);
  assert.equal(seenUserId, 7);
  assert.equal(res.body.days.length, 1);
});

test('API: /api/calendar は複数の献立表の日付をまとめて返し、既存の献立詳細は変えない', async () => {
  const server = createApp({ dbPath: ':memory:', apiKey: '' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const post = (plan) => fetch(`${base}/api/menus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan, source: 'api' }),
    }).then((r) => r.json());
    const a = await post(miniPlan('A', '2026-11-30', ['2026-11-30', '2026-12-01']));
    const b = await post(miniPlan('B', '2026-12-01', ['2026-12-01', '2027-01-05']));
    const undated = await post({ title: 'U', days: [{ date: null, dayLabel: '日付なし', meals: [{ type: 'dinner', name: 'なし', recipe: {} }] }] });

    const res = await fetch(`${base}/api/calendar`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.days.length, 4);
    assert.deepEqual(data.days.map((d) => d.date), ['2026-12-01', '2027-01-05', '2026-11-30', '2026-12-01']);
    assert.deepEqual(new Set(data.days.map((d) => d.menuId)), new Set([a.menu.id, b.menu.id]));
    assert.ok(!data.days.some((d) => d.menuId === undated.menu.id));
    assert.equal(data.days.filter((d) => d.menuId === a.menu.id)[0].meals[0].name, 'Aの料理1');

    const detail = await fetch(`${base}/api/menus/${a.menu.id}`).then((r) => r.json());
    assert.equal(detail.menu.days.length, 2);
    assert.equal(detail.menu.days[0].meals[0].recipe.servings, '2人分');
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('worker: /api/calendar はログインが必要で、ログイン中ユーザーの全献立だけを返す', async () => {
  const sqlite = openDb(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        iterations INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rate_limit (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        window_start INTEGER NOT NULL
      );
    `);
    createMenu(sqlite, miniPlan('A', '2026-12-29', ['2026-12-29']), 'api', 1);
    createMenu(sqlite, miniPlan('B', '2026-12-29', ['2026-12-29']), 'api', 1);
    createMenu(sqlite, miniPlan('C', '2026-12-29', ['2026-12-29', '2027-01-02']), 'api', 2);
    const now = new Date();
    const insertUser = sqlite.prepare(
      'INSERT INTO users (id, username, password_hash, salt, iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertUser.run(1, 'a@example.com', 'hash', 'salt', 1, now.toISOString());
    insertUser.run(2, 'b@example.com', 'hash', 'salt', 1, now.toISOString());
    const token = 'calendar-session-token';
    sqlite
      .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(await sha256Hex(token), 1, now.toISOString(), new Date(now.getTime() + 86400_000).toISOString());
    const env = { DB: makeD1(sqlite) };

    const unauth = await worker.fetch(new Request('https://kondatecho.example/api/calendar'), env);
    assert.equal(unauth.status, 401);

    const res = await worker.fetch(
      new Request('https://kondatecho.example/api/calendar', { headers: { cookie: `kondatecho_session=${token}` } }),
      env,
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') || '', /no-store/);
    const data = await res.json();
    assert.equal(data.days.length, 2);
    // 同じ日の2つの献立表が両方返り、他の利用者の献立は含まない
    assert.deepEqual(data.days.map((day) => day.menuTitle), ['B', 'A']);
    assert.ok(data.days.every((day) => day.date === '2026-12-29'));
    assert.equal(data.days[0].meals[0].name, 'Bの料理1');
    assert.ok(!data.days.some((day) => day.menuTitle === 'C'));
  } finally {
    sqlite.close();
  }
});

test('calendar.js: ローカルサーバーから配信される', async () => {
  const server = createApp({ dbPath: ':memory:', apiKey: '' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/calendar.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /javascript/);
    const body = await res.text();
    assert.match(body, /calendarCells/);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
