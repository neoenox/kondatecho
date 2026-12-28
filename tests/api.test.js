import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createApp } from '../server.js';

const samplePlan = {
  title: '年末の献立',
  start_date: '2026-12-16',
  days: [
    {
      date: '2026-12-16',
      day_label: '水',
      meals: [
        {
          type: 'breakfast',
          name: 'トーストと目玉焼き',
          recipe: {
            servings: '2人分',
            time_minutes: 10,
            ingredients: [
              { name: '食パン', quantity: '4枚', category: '主食・穀物' },
              { name: '卵', quantity: '2個', category: '乳製品' },
            ],
            steps: ['食パンを焼く。', '卵を焼いて乗せる。'],
          },
        },
        {
          type: 'lunch',
          name: '焼きそば',
          recipe: {
            servings: '2人分',
            time_minutes: 15,
            ingredients: [
              { name: '焼きそば麺', quantity: '2玉', category: '主食・穀物' },
              { name: 'キャベツ', quantity: '1/4個', category: '野菜・果物' },
              { name: '豚こま肉', quantity: '150g', category: '肉・魚' },
              { name: 'ソース', quantity: '大さじ2', category: '調味料・油' },
            ],
            steps: ['野菜と肉を炒める。', '麺とソースを加えて炒める。'],
          },
        },
        {
          type: 'dinner',
          name: '肉じゃが',
          recipe: {
            servings: '2人分',
            time_minutes: 40,
            ingredients: [
              { name: 'じゃがいも', quantity: '3個', category: '野菜・果物' },
              { name: '玉ねぎ', quantity: '1個', category: '野菜・果物' },
              { name: '豚こま肉', quantity: '200g', category: '肉・魚' },
              { name: '醤油', quantity: '大さじ2', category: '調味料・油' },
              { name: '砂糖', quantity: '大さじ1', category: '調味料・油' },
            ],
            steps: ['野菜を切る。', '炒めて煮る。'],
          },
        },
      ],
    },
    {
      date: '2026-12-17',
      day_label: '木',
      meals: [
        {
          type: 'breakfast',
          name: 'おにぎりと味噌汁',
          recipe: {
            servings: '2人分',
            time_minutes: 10,
            ingredients: [
              { name: 'ご飯', quantity: '2合', category: '主食・穀物' },
              { name: '味噌', quantity: '大さじ2', category: '調味料・油' },
              { name: '玉ねぎ', quantity: '1/2個', category: '野菜・果物' },
            ],
            steps: ['おにぎりを握る。', '味噌汁を作る。'],
          },
        },
        {
          type: 'lunch',
          name: 'オムライス',
          recipe: {
            servings: '2人分',
            time_minutes: 20,
            ingredients: [
              { name: 'ご飯', quantity: '2合', category: '主食・穀物' },
              { name: '卵', quantity: '4個', category: '乳製品・卵' },
              { name: '玉ねぎ', quantity: '1/2個', category: '野菜・果物' },
              { name: 'ケチャップ', quantity: '大さじ3', category: '調味料・油' },
            ],
            steps: ['チキンライスを作る。', '卵で包む。'],
          },
        },
        {
          type: 'dinner',
          name: '鮭の塩焼き定食',
          recipe: {
            servings: '2人分',
            time_minutes: 20,
            ingredients: [
              { name: '鮭', quantity: '2切れ', category: '肉・魚' },
              { name: '大根', quantity: '1/3本', category: '野菜・果物' },
              { name: '醤油', quantity: '大さじ1', category: '調味料・油' },
              { name: 'ご飯', quantity: '2合', category: '主食・穀物' },
            ],
            steps: ['鮭を焼く。', '大根おろしを作る。'],
          },
        },
      ],
    },
  ],
};

const sampleText = `以下が献立です。\n\n\`\`\`json\n${JSON.stringify(samplePlan)}\n\`\`\`\n`;

async function startApp(options = {}) {
  const server = createApp({ dbPath: ':memory:', apiKey: '', ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const request = async (path, { method = 'GET', body } = {}) => {
    const payload = body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const res = await fetch(base + path, { method, ...payload });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: res.status, data, headers: res.headers };
  };
  const close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });
  return { server, base, request, close };
}

test('API: 静的ファイルと設定', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const html = await app.request('/');
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /text\/html/);
  assert.match(html.data, /こんだて帖/);

  const js = await app.request('/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);

  const css = await app.request('/style.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);

  const missing = await app.request('/server.js');
  assert.equal(missing.status, 404);

  const config = await app.request('/api/config');
  assert.equal(config.status, 200);
  assert.equal(config.data.aiEnabled, false);
  assert.ok(config.data.categories.includes('野菜・果物'));
});

test('API: プロンプト生成・貼り付け取り込み・保存・チェック・削除の一連の流れ', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  // プロンプト
  const promptRes = await app.request('/api/prompt', {
    method: 'POST',
    body: { startDate: '2026-12-16', days: 2, servings: 2, notes: '節約', meals: ['dinner'] },
  });
  assert.equal(promptRes.status, 200);
  assert.match(promptRes.data.prompt, /2026-12-16（水）/);
  assert.match(promptRes.data.prompt, /節約/);
  assert.match(promptRes.data.prompt, /作る食事: 夕食（1日 1 食）/);
  assert.match(promptRes.data.prompt, /"type": "dinner"/);
  assert.doesNotMatch(promptRes.data.prompt, /朝食/);

  // 取り込み（失敗パターン）
  const badParse = await app.request('/api/parse', { method: 'POST', body: { text: 'JSONなし' } });
  assert.equal(badParse.status, 400);
  assert.ok(badParse.data.error);
  const emptyParse = await app.request('/api/parse', { method: 'POST', body: { text: '  ' } });
  assert.equal(emptyParse.status, 400);

  // 取り込み（成功）
  const parseRes = await app.request('/api/parse', { method: 'POST', body: { text: sampleText } });
  assert.equal(parseRes.status, 200);
  assert.equal(parseRes.data.plan.title, '年末の献立');
  assert.equal(parseRes.data.plan.days.length, 2);
  assert.equal(parseRes.data.shoppingCount, 15);
  assert.deepEqual(parseRes.data.warnings, []);

  // 保存
  const saveRes = await app.request('/api/menus', {
    method: 'POST',
    body: { plan: parseRes.data.plan, source: 'chatgpt' },
  });
  assert.equal(saveRes.status, 201);
  const menu = saveRes.data.menu;
  assert.ok(menu.id > 0);
  assert.equal(menu.title, '年末の献立');
  assert.equal(menu.source, 'chatgpt');
  assert.equal(menu.days.length, 2);
  assert.equal(menu.days[0].meals.length, 3);
  assert.equal(menu.days[0].meals[0].name, 'トーストと目玉焼き');
  assert.equal(menu.days[0].meals[0].recipe.ingredients[1].name, '卵');
  assert.equal(menu.shoppingItems.length, 15);
  assert.ok(menu.shoppingItems.every((item) => item.checked === false));

  const byName = Object.fromEntries(menu.shoppingItems.map((item) => [item.name, item]));
  assert.equal(byName['玉ねぎ'].quantity, '2個');
  assert.equal(byName['卵'].quantity, '6個');
  assert.equal(byName['豚こま肉'].quantity, '350g');
  assert.equal(byName['ご飯'].quantity, '6合');
  assert.equal(byName['醤油'].quantity, '大さじ3');
  assert.equal(byName['卵'].category, '乳製品・卵');

  // カテゴリ順（野菜・果物 → 肉・魚 → 乳製品・卵 → 主食・穀物 → 調味料・油）になっている
  const catOrder = menu.shoppingItems.map((item) => item.category);
  const uniqueCats = [...new Set(catOrder)];
  assert.deepEqual(uniqueCats, ['野菜・果物', '肉・魚', '乳製品・卵', '主食・穀物', '調味料・油']);

  // 一覧
  const listRes = await app.request('/api/menus');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.menus.length, 1);
  const summary = listRes.data.menus[0];
  assert.equal(summary.id, menu.id);
  assert.equal(summary.dayCount, 2);
  assert.equal(summary.mealCount, 6);
  assert.equal(summary.itemCount, 15);
  assert.equal(summary.checkedCount, 0);
  assert.equal(summary.startDate, '2026-12-16');
  assert.equal(summary.endDate, '2026-12-17');

  // チェック
  const item = byName['玉ねぎ'];
  const checkRes = await app.request(`/api/menus/${menu.id}/items/${item.id}`, {
    method: 'PATCH',
    body: { checked: true },
  });
  assert.equal(checkRes.status, 200);
  assert.deepEqual(checkRes.data.item, { id: item.id, checked: true });

  const detailAfterCheck = await app.request(`/api/menus/${menu.id}`);
  assert.equal(detailAfterCheck.data.menu.shoppingItems.find((i) => i.id === item.id).checked, true);
  assert.equal(detailAfterCheck.data.menu.shoppingItems.filter((i) => i.checked).length, 1);

  const listAfterCheck = await app.request('/api/menus');
  assert.equal(listAfterCheck.data.menus[0].checkedCount, 1);

  // チェックの異常系
  const badCheck = await app.request(`/api/menus/${menu.id}/items/${item.id}`, { method: 'PATCH', body: {} });
  assert.equal(badCheck.status, 400);
  const missingItem = await app.request(`/api/menus/${menu.id}/items/99999`, {
    method: 'PATCH',
    body: { checked: false },
  });
  assert.equal(missingItem.status, 404);
  const wrongMenu = await app.request(`/api/menus/99999/items/${item.id}`, {
    method: 'PATCH',
    body: { checked: false },
  });
  assert.equal(wrongMenu.status, 404);

  // 保存の異常系
  const invalidSave = await app.request('/api/menus', { method: 'POST', body: { plan: { title: 'x' } } });
  assert.equal(invalidSave.status, 400);
  assert.match(invalidSave.data.error, /days/);

  // 詳細の異常系
  const notFound = await app.request('/api/menus/99999');
  assert.equal(notFound.status, 404);

  // 削除
  const delRes = await app.request(`/api/menus/${menu.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 204);
  const afterDelete = await app.request(`/api/menus/${menu.id}`);
  assert.equal(afterDelete.status, 404);
  const listAfterDelete = await app.request('/api/menus');
  assert.equal(listAfterDelete.data.menus.length, 0);
  const delAgain = await app.request(`/api/menus/${menu.id}`, { method: 'DELETE' });
  assert.equal(delAgain.status, 404);
});

test('API: 削除すると買い物リストのチェックも一緒に消える', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const parsed = await app.request('/api/parse', { method: 'POST', body: { text: sampleText } });
  const saved = await app.request('/api/menus', { method: 'POST', body: { plan: parsed.data.plan } });
  const menuId = saved.data.menu.id;
  await app.request(`/api/menus/${menuId}/items/${saved.data.menu.shoppingItems[0].id}`, {
    method: 'PATCH',
    body: { checked: true },
  });
  const del = await app.request(`/api/menus/${menuId}`, { method: 'DELETE' });
  assert.equal(del.status, 204);

  // 再度保存した献立のチェックは引き継がれない
  const saved2 = await app.request('/api/menus', { method: 'POST', body: { plan: parsed.data.plan } });
  assert.ok(saved2.data.menu.shoppingItems.every((item) => item.checked === false));
});

test('API: OPENAI_API_KEY 未設定なら /api/generate は使い方を返す', async (t) => {
  const app = await startApp();
  t.after(() => app.close());
  const res = await app.request('/api/generate', {
    method: 'POST',
    body: { startDate: '2026-12-16', days: 2, servings: 2, notes: '' },
  });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /OPENAI_API_KEY/);
});

test('API: APIキーがあれば OpenAI を呼んで献立を返す（モック）', async (t) => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify(samplePlan) } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const app = await startApp({ apiKey: 'sk-test', model: 'gpt-test', fetchImpl: fakeFetch });
  t.after(() => app.close());

  const config = await app.request('/api/config');
  assert.equal(config.data.aiEnabled, true);
  assert.equal(config.data.model, 'gpt-test');

  const res = await app.request('/api/generate', {
    method: 'POST',
    body: { startDate: '2026-12-16', days: 2, servings: 2, notes: '和食中心' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.plan.title, '年末の献立');
  assert.equal(res.data.plan.days.length, 2);
  assert.equal(res.data.shoppingCount, 15);

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.openai\.com\/v1\/chat\/completions$/);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test');
  assert.equal(calls[0].body.model, 'gpt-test');
  assert.equal(calls[0].body.max_tokens, 4096);
  assert.equal(calls[0].body.response_format.type, 'json_object');
  assert.match(calls[0].body.messages[1].content, /和食中心/);

  // 生成した献立はそのまま保存できる
  const saved = await app.request('/api/menus', { method: 'POST', body: { plan: res.data.plan, source: 'api' } });
  assert.equal(saved.status, 201);
  assert.equal(saved.data.menu.source, 'api');
});

test('API: OpenAI のエラーや接続失敗は 502 として返す（モック）', async (t) => {
  const failingFetch = async () =>
    new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  const app = await startApp({ apiKey: 'sk-bad', fetchImpl: failingFetch });
  t.after(() => app.close());
  const res = await app.request('/api/generate', { method: 'POST', body: {} });
  assert.equal(res.status, 502);
  assert.match(res.data.error, /HTTP 401/);
  assert.doesNotMatch(res.data.error, /Incorrect API key/);

  const throwingFetch = async () => {
    throw new TypeError('fetch failed');
  };
  const app2 = await startApp({ apiKey: 'sk-test', fetchImpl: throwingFetch });
  t.after(() => app2.close());
  const res2 = await app2.request('/api/generate', { method: 'POST', body: {} });
  assert.equal(res2.status, 502);
  assert.match(res2.data.error, /通信に失敗しました/);
});

test('API: Host / Origin / Sec-Fetch-Site を検証する', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const rawGet = (headers) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: app.server.address().port, path: '/api/menus', method: 'GET', headers },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end();
    });

  assert.equal(await rawGet({ Host: 'evil.example' }), 403);
  assert.equal(await rawGet({ Host: '127.0.0.1' }), 200);
  assert.equal(await rawGet({ Origin: 'https://evil.example' }), 403);
  assert.equal(await rawGet({ Origin: 'null' }), 403);
  assert.equal(await rawGet({ Origin: 'http://127.0.0.1:3000' }), 200);

  const crossSitePost = await fetch(app.base + '/api/prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
    body: '{}',
  });
  assert.equal(crossSitePost.status, 403);
});

test('API: Content-Type・サイズ・JSON構造・ID を検証する', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const plain = await fetch(app.base + '/api/prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ days: 1 }),
  });
  assert.equal(plain.status, 415);

  const arrayBody = await fetch(app.base + '/api/prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '[]',
  });
  assert.equal(arrayBody.status, 400);

  const oversized = await fetch(app.base + '/api/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'a'.repeat(2 * 1024 * 1024) }),
  });
  assert.equal(oversized.status, 413);

  const unsafeId = await fetch(app.base + '/api/menus/9007199254740993');
  assert.equal(unsafeId.status, 400);
});

test('API: 献立一覧の並び順を保存し、一覧の読み直しでも保たれる', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const parsed = await app.request('/api/parse', { method: 'POST', body: { text: sampleText } });
  const basePlan = parsed.data.plan;
  const save = async (title) => {
    const res = await app.request('/api/menus', {
      method: 'POST',
      body: { plan: { ...basePlan, title } },
    });
    assert.equal(res.status, 201);
    return res.data.menu;
  };
  const a = await save('A');
  const b = await save('B');
  const c = await save('C');

  const listIds = async () => (await app.request('/api/menus')).data.menus.map((m) => m.id);
  // 新しく保存した献立が先頭に並ぶ
  assert.deepEqual(await listIds(), [c.id, b.id, a.id]);

  // 並べ替えを保存する
  const reorder = await app.request('/api/menus/order', {
    method: 'PATCH',
    body: { ids: [a.id, c.id, b.id] },
  });
  assert.equal(reorder.status, 200);
  assert.deepEqual(reorder.data.ids, [a.id, c.id, b.id]);
  // 一覧を読み直しても（再読み込み相当）新しい順番のまま
  assert.deepEqual(await listIds(), [a.id, c.id, b.id]);

  // 並べ替えの後も詳細の取得やチェックは今までどおり使える
  const detail = await app.request(`/api/menus/${a.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.menu.title, 'A');
  assert.equal(detail.data.menu.days.length, 2);
  const item = detail.data.menu.shoppingItems[0];
  const check = await app.request(`/api/menus/${a.id}/items/${item.id}`, {
    method: 'PATCH',
    body: { checked: true },
  });
  assert.equal(check.status, 200);
  assert.deepEqual(await listIds(), [a.id, c.id, b.id]);

  // 新しい献立は並べ替え後の一覧でも先頭に入る
  const d = await save('D');
  assert.deepEqual(await listIds(), [d.id, a.id, c.id, b.id]);

  // 異常系: 空・重複・未知のID・一部だけ・非整数は並び順を変えない
  const before = await listIds();
  for (const body of [
    {},
    { ids: [] },
    { ids: 'not-array' },
    { ids: [a.id, a.id] },
    { ids: [a.id, c.id] },
    { ids: [a.id, c.id, b.id, 99999] },
    { ids: [a.id, c.id, b.id, -1] },
    { ids: [a.id, c.id, b.id, 1.5] },
  ]) {
    const res = await app.request('/api/menus/order', { method: 'PATCH', body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(res.data.error);
  }
  assert.deepEqual(await listIds(), before);

  // 削除した献立を含む並び順は保存できない
  const del = await app.request(`/api/menus/${b.id}`, { method: 'DELETE' });
  assert.equal(del.status, 204);
  const stale = await app.request('/api/menus/order', {
    method: 'PATCH',
    body: { ids: [a.id, c.id, b.id, d.id] },
  });
  assert.equal(stale.status, 400);
  const remaining = await app.request('/api/menus/order', {
    method: 'PATCH',
    body: { ids: [d.id, c.id, a.id] },
  });
  assert.equal(remaining.status, 200);
  assert.deepEqual(await listIds(), [d.id, c.id, a.id]);

  // GET は受け付けない
  const wrongMethod = await app.request('/api/menus/order');
  assert.equal(wrongMethod.status, 404);
});

test('API: 並び替え列のない既存DBは、これまでの表示順のまま位置を埋めて移行する', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kondatecho-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'legacy.db');

  // 旧バージョンのスキーマ（position 列なし・user_id 列あり）で既存データを作る
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE menus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      start_date TEXT,
      source TEXT NOT NULL DEFAULT 'chatgpt',
      user_id INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      menu_id INTEGER NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
      date TEXT,
      day_label TEXT NOT NULL,
      position INTEGER NOT NULL
    );
    CREATE TABLE meals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day_id INTEGER NOT NULL REFERENCES days(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      recipe_json TEXT NOT NULL,
      position INTEGER NOT NULL
    );
    CREATE TABLE shopping_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      menu_id INTEGER NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      quantity TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'その他',
      checked INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL
    );
  `);
  const insert = legacy.prepare(
    'INSERT INTO menus (title, start_date, source, user_id, created_at) VALUES (?, ?, ?, NULL, ?)',
  );
  insert.run('古い献立', '2026-12-01', 'chatgpt', '2026-12-01T00:00:00.000Z');
  insert.run('中くらいの献立', '2026-12-02', 'api', '2026-12-02T00:00:00.000Z');
  insert.run('新しい献立', '2026-12-03', 'chatgpt', '2026-12-03T00:00:00.000Z');
  legacy.close();

  const server = createApp({ dbPath, apiKey: '' });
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
  t.after(() => close());

  // 移行前と同じ順番（作成日時の新しい順）で読める
  const list = await request('/api/menus');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.menus.map((m) => m.title), ['新しい献立', '中くらいの献立', '古い献立']);
  assert.equal(list.data.menus[1].source, 'api');

  // 並べ替えを保存してから開き直しても保たれる
  const ids = list.data.menus.map((m) => m.id);
  const reorder = await request('/api/menus/order', {
    method: 'PATCH',
    body: { ids: [ids[2], ids[0], ids[1]] },
  });
  assert.equal(reorder.status, 200);
  await close();

  const server2 = createApp({ dbPath, apiKey: '' });
  server2.listen(0, '127.0.0.1');
  await once(server2, 'listening');
  t.after(() => new Promise((resolve) => server2.close(() => resolve())));
  const reopened = await fetch(`http://127.0.0.1:${server2.address().port}/api/menus`).then((r) => r.json());
  assert.deepEqual(reopened.menus.map((m) => m.title), ['古い献立', '新しい献立', '中くらいの献立']);
});

test('API: OpenAI 生成の同時実行数を制限する', async (t) => {
  const fakeFetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(samplePlan) } }] }), {
      status: 200,
    });
  };
  const app = await startApp({ apiKey: 'sk-test', fetchImpl: fakeFetch });
  t.after(() => app.close());

  const generate = () =>
    fetch(app.base + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  const results = await Promise.all([generate(), generate(), generate()]);
  assert.deepEqual(
    results.map((r) => r.status).sort(),
    [200, 200, 429],
  );
});

test('API: 保存済みの献立の1日分だけを置き換え、ほかの日と買い物リストを更新する', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const parsed = await app.request('/api/parse', { method: 'POST', body: { text: sampleText } });
  const saved = await app.request('/api/menus', { method: 'POST', body: { plan: parsed.data.plan } });
  const menu = saved.data.menu;
  const day1Names = menu.days[0].meals.map((meal) => meal.name);
  const day2 = menu.days[1];

  // 玉ねぎのチェックを付けておく（置き換え後も同じ名前なら引き継ぐ）
  const onion = menu.shoppingItems.find((item) => item.name === '玉ねぎ');
  await app.request(`/api/menus/${menu.id}/items/${onion.id}`, { method: 'PATCH', body: { checked: true } });

  // 1日分だけの追加プロンプト
  const dayPrompt = await app.request('/api/prompt/day', {
    method: 'POST',
    body: {
      date: '2026-12-17',
      dayLabel: '木',
      meals: day2.meals.map((meal) => ({ type: meal.type, name: meal.name })),
      servings: '2',
      extra: 'もっと子どもが食べやすい',
    },
  });
  assert.equal(dayPrompt.status, 200);
  assert.match(dayPrompt.data.prompt, /2026-12-17（木）/);
  assert.match(dayPrompt.data.prompt, /オムライス/);
  assert.match(dayPrompt.data.prompt, /もっと子どもが食べやすい/);

  // ChatGPT の返答（meals の配列だけ）を取り込む
  const reply = [
    {
      type: 'dinner',
      name: '親子丼',
      recipe: {
        servings: '2人分',
        time_minutes: 20,
        ingredients: [
          { name: '鶏もも肉', quantity: '200g', category: '肉・魚' },
          { name: '玉ねぎ', quantity: '1/2個', category: '野菜・果物' },
          { name: '卵', quantity: '3個', category: '乳製品・卵' },
          { name: 'ご飯', quantity: '2合', category: '主食・穀物' },
        ],
        prep: ['玉ねぎを薄切りにする。'],
        steps: ['鶏肉を一口大に切る。', '中火で煮る。', '卵を回し入れる。', '半熟で火を止める。'],
        tips: ['卵は2回に分けて入れるとふんわり仕上がる。'],
        make_ahead: '冷蔵で1日。',
      },
    },
  ];
  const parseDay = await app.request('/api/parse/day', {
    method: 'POST',
    body: { text: JSON.stringify(reply), date: '2026-12-17' },
  });
  assert.equal(parseDay.status, 200);
  assert.equal(parseDay.data.day.date, '2026-12-17');
  assert.equal(parseDay.data.day.dayLabel, '木');
  assert.equal(parseDay.data.day.meals[0].name, '親子丼');
  assert.deepEqual(parseDay.data.day.meals[0].recipe.tips, ['卵は2回に分けて入れるとふんわり仕上がる。']);

  // その日だけ置き換える
  const patch = await app.request(`/api/menus/${menu.id}/days`, { method: 'PATCH', body: { day: parseDay.data.day } });
  assert.equal(patch.status, 200);
  const updated = patch.data.menu;
  assert.equal(updated.days.length, 2);
  assert.deepEqual(updated.days[0].meals.map((meal) => meal.name), day1Names);
  assert.deepEqual(updated.days[1].meals.map((meal) => meal.name), ['親子丼']);
  assert.deepEqual(updated.days[1].meals[0].recipe.prep, ['玉ねぎを薄切りにする。']);
  assert.equal(updated.days[1].meals[0].recipe.makeAhead, '冷蔵で1日。');

  const byName = Object.fromEntries(updated.shoppingItems.map((item) => [item.name, item]));
  assert.ok(byName['鶏もも肉'], '新しい材料が買い物リストに入る');
  assert.equal(byName['玉ねぎ'].checked, true, '同じ材料のチェックは引き継ぐ');
  assert.ok(!byName['味噌'], '置き換えで使わなくなった材料は消える');
  assert.ok(!byName['ケチャップ']);
  assert.ok(!byName['鮭']);

  // 再読み込みしても置き換えた内容が残る
  const reloaded = await app.request(`/api/menus/${menu.id}`);
  assert.equal(reloaded.status, 200);
  assert.deepEqual(reloaded.data.menu.days[1].meals.map((meal) => meal.name), ['親子丼']);
  assert.equal(reloaded.data.menu.days.length, 2);

  // 異常系
  const badBody = await app.request(`/api/menus/${menu.id}/days`, {
    method: 'PATCH',
    body: { day: { date: '2026-12-17' } },
  });
  assert.equal(badBody.status, 400);
  const badDate = await app.request(`/api/menus/${menu.id}/days`, {
    method: 'PATCH',
    body: { day: { date: '2026-13-40', meals: reply } },
  });
  assert.equal(badDate.status, 400);
  // 料理が空の日で置き換えて、献立と買い物リストを空にできない
  const emptyMeals = await app.request(`/api/menus/${menu.id}/days`, {
    method: 'PATCH',
    body: { day: { date: '2026-12-17', meals: [] } },
  });
  assert.equal(emptyMeals.status, 400);
  const namelessMeals = await app.request(`/api/menus/${menu.id}/days`, {
    method: 'PATCH',
    body: { day: { date: '2026-12-17', meals: [{ type: 'dinner' }] } },
  });
  assert.equal(namelessMeals.status, 400);
  const missingDay = await app.request(`/api/menus/${menu.id}/days`, {
    method: 'PATCH',
    body: { day: { date: '2026-12-25', meals: reply } },
  });
  assert.equal(missingDay.status, 404);
  const missingMenu = await app.request('/api/menus/99999/days', {
    method: 'PATCH',
    body: { day: parseDay.data.day },
  });
  assert.equal(missingMenu.status, 404);
});

test('API: 1日分の取り込みは、取り込めない返答に理由を返す', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const noJson = await app.request('/api/parse/day', {
    method: 'POST',
    body: { text: 'すみません、作れませんでした。', date: '2026-12-17' },
  });
  assert.equal(noJson.status, 400);
  assert.ok(noJson.data.error);

  const empty = await app.request('/api/parse/day', { method: 'POST', body: { text: '  ' } });
  assert.equal(empty.status, 400);

  const otherDay = await app.request('/api/parse/day', {
    method: 'POST',
    body: {
      text: JSON.stringify({ days: [{ date: '2026-12-18', meals: [{ type: 'dinner', name: 'カレー' }] }] }),
      date: '2026-12-17',
    },
  });
  assert.equal(otherDay.status, 400);
  assert.match(otherDay.data.error, /2026-12-17/);
});
