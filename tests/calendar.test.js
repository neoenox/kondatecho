import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { createApp } from '../server.js';
import {
  calendarCells,
  formatISODate,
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
