import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createApiHandler } from '../lib/api.js';
import { createApp } from '../server.js';

const miniPlan = {
  title: 'テスト献立',
  start_date: '2026-12-17',
  days: [
    {
      date: '2026-12-17',
      day_label: '木',
      meals: [
        {
          type: 'dinner',
          name: 'カレー',
          recipe: {
            servings: '2人分',
            time_minutes: 30,
            ingredients: [{ name: '玉ねぎ', quantity: '1個', category: '野菜・果物' }],
            steps: ['煮る。'],
          },
        },
      ],
    },
  ],
};

async function startApp(options = {}) {
  const server = createApp({ dbPath: ':memory:', apiKey: '', ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, { method = 'GET', body } = {}) => {
    const payload = body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const res = await fetch(base + path, { method, ...payload });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };
  const close = () => new Promise((resolve) => server.close(() => resolve()));
  return { request, close };
}

test('API: 献立保存時に前回の入力内容を覚えて次回へ引き継ぐ', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  // まだ保存していなければ空
  const initial = await app.request('/api/prefs');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.prefs, null);

  const saveRes = await app.request('/api/menus', {
    method: 'POST',
    body: {
      plan: miniPlan,
      source: 'chatgpt',
      prefs: { meals: ['dinner', 'breakfast'], days: 5, servings: 3, notes: '和食中心、魚を2回' },
    },
  });
  assert.equal(saveRes.status, 201);

  const saved = await app.request('/api/prefs');
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.prefs, {
    meals: ['breakfast', 'dinner'],
    days: 5,
    servings: 3,
    notes: '和食中心、魚を2回',
  });

  // 次に別の条件で保存すると上書きされる
  const save2 = await app.request('/api/menus', {
    method: 'POST',
    body: { plan: miniPlan, source: 'api', prefs: { meals: ['lunch'], days: 2, servings: 1, notes: '' } },
  });
  assert.equal(save2.status, 201);
  const updated = await app.request('/api/prefs');
  assert.deepEqual(updated.data.prefs, { meals: ['lunch'], days: 2, servings: 1, notes: '' });

  // 不正な条件では上書きせず、献立の保存自体は成功する
  const save3 = await app.request('/api/menus', {
    method: 'POST',
    body: { plan: miniPlan, source: 'api', prefs: { meals: [], days: 99, servings: 0, notes: '' } },
  });
  assert.equal(save3.status, 201);
  const kept = await app.request('/api/prefs');
  assert.deepEqual(kept.data.prefs, { meals: ['lunch'], days: 2, servings: 1, notes: '' });

  // prefs なしの保存では条件を変えない
  const save4 = await app.request('/api/menus', { method: 'POST', body: { plan: miniPlan, source: 'api' } });
  assert.equal(save4.status, 201);
  const keptAgain = await app.request('/api/prefs');
  assert.deepEqual(keptAgain.data.prefs, { meals: ['lunch'], days: 2, servings: 1, notes: '' });
});

test('API: 前回の入力内容はサーバーを開き直しても残る', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kondatecho-prefs-'));
  const dbPath = join(dir, 'app.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const app = await startApp({ dbPath });
  const prefs = { meals: ['breakfast', 'lunch'], days: 4, servings: 2, notes: '平日は30分以内' };
  const save = await app.request('/api/menus', { method: 'POST', body: { plan: miniPlan, source: 'api', prefs } });
  assert.equal(save.status, 201);
  await app.close();

  const app2 = await startApp({ dbPath });
  t.after(() => app2.close());
  const reopened = await app2.request('/api/prefs');
  assert.deepEqual(reopened.data.prefs, prefs);
});

test('API: 献立の保存に失敗したら前回の入力内容を更新しない', async () => {
  let prefsSaved = false;
  const db = {
    createMenu: async () => {
      throw new Error('DB failed');
    },
    saveFormPrefs: async () => {
      prefsSaved = true;
    },
  };
  const handle = createApiHandler({ db });
  await assert.rejects(
    () =>
      handle({
        method: 'POST',
        path: '/api/menus',
        readJson: async () => ({ plan: miniPlan, prefs: { meals: ['dinner'], days: 3, servings: 2, notes: '' } }),
        userId: 1,
      }),
    /DB failed/,
  );
  assert.equal(prefsSaved, false);
});

test('既存DB（0004 適用前）を開いても form_prefs が使える', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kondatecho-prefs-old-'));
  const dbPath = join(dir, 'app.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 0004 以前のテーブルだけがある DB を作る
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE menus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      start_date TEXT,
      source TEXT NOT NULL DEFAULT 'chatgpt',
      user_id INTEGER,
      position INTEGER,
      created_at TEXT NOT NULL
    );
  `);
  legacy.close();

  const app = await startApp({ dbPath });
  t.after(() => app.close());
  const prefs = { meals: ['dinner'], days: 7, servings: 2, notes: '' };
  const save = await app.request('/api/menus', { method: 'POST', body: { plan: miniPlan, source: 'api', prefs } });
  assert.equal(save.status, 201);
  const saved = await app.request('/api/prefs');
  assert.deepEqual(saved.data.prefs, prefs);
});
