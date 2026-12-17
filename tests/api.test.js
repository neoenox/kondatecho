import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';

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
