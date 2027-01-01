import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { sha256Hex } from '../lib/auth.js';
import { openDb } from '../lib/db.js';
import { isTransientDbError, withD1Retry } from '../lib/d1-retry.js';
import worker from '../worker.js';
import { createApp } from '../server.js';

// ---------- テスト用の D1 もどき（指定した SQL を決まった回数だけ失敗させられる） ----------

function makeD1() {
  const sqlite = openDb(':memory:');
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
  const state = {
    failures: [],
    calls: [],
    failFor(sql) {
      const failure = state.failures.find((item) => item.remaining > 0 && sql.includes(item.match));
      if (!failure) return;
      failure.remaining -= 1;
      throw failure.error;
    },
  };
  const prepare = (sql) => {
    const statement = {
      args: [],
      bind(...args) {
        statement.args = args;
        return statement;
      },
      async first() {
        state.calls.push(sql);
        state.failFor(sql);
        return sqlite.prepare(sql).get(...statement.args) ?? null;
      },
      async all() {
        state.calls.push(sql);
        state.failFor(sql);
        return { results: sqlite.prepare(sql).all(...statement.args) };
      },
      async run() {
        state.calls.push(sql);
        state.failFor(sql);
        const info = sqlite.prepare(sql).run(...statement.args);
        return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
      },
    };
    return statement;
  };
  return {
    sqlite,
    state,
    prepare,
    async batch(statements) {
      return Promise.all(statements.map((statement) => statement.run()));
    },
  };
}

async function addUserWithSession(d1, id = 1, username = 'hanako@example.com') {
  d1.sqlite
    .prepare('INSERT INTO users (id, username, password_hash, salt, iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, username, 'hash', 'salt', 1, new Date().toISOString());
  const token = `secret-session-token-${id}`;
  const now = new Date();
  d1.sqlite
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(
      await sha256Hex(token),
      id,
      now.toISOString(),
      new Date(now.getTime() + 86400_000).toISOString(),
    );
  return token;
}

function captureConsoleError() {
  const original = console.error;
  const logs = [];
  console.error = (...args) => {
    logs.push(args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' '));
  };
  return {
    logs,
    restore() {
      console.error = original;
    },
  };
}

// ---------- Cookie のエンコード異常 ----------

test('worker: Cookie のパーセントエンコードが壊れていても 500 にせず、未ログインとして扱う', async () => {
  const d1 = makeD1();
  const res = await worker.fetch(
    new Request('https://kondatecho.example/api/config', {
      headers: { cookie: 'kondatecho_session=%E0%A4%A' },
    }),
    { DB: d1 },
  );
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error, 'ログインが必要です。');

  const login = await worker.fetch(
    new Request('https://kondatecho.example/login', {
      headers: { cookie: 'kondatecho_last_username=%E0%A4%A' },
    }),
    {},
  );
  assert.equal(login.status, 200);
});

// ---------- D1 の一時的なエラー ----------

test('d1-retry: 一時エラーだけ再試行し、制約違反などは再試行しない', async () => {
  let allCalls = 0;
  const flaky = {
    bind() {
      return flaky;
    },
    async all() {
      allCalls += 1;
      if (allCalls === 1) throw new Error('D1_ERROR: Network connection lost.');
      return { results: [{ ok: 1 }] };
    },
  };
  const d1 = withD1Retry({ prepare: () => flaky }, { retries: 1, delayMs: 0 });
  assert.deepEqual(await d1.prepare('SELECT 1').bind().all(), { results: [{ ok: 1 }] });
  assert.equal(allCalls, 2);

  let batchCalls = 0;
  const batchD1 = withD1Retry(
    {
      prepare: () => flaky,
      async batch() {
        batchCalls += 1;
        if (batchCalls === 1) throw new Error('D1_ERROR: database is locked: SQLITE_BUSY');
        return [{ meta: { changes: 1 } }];
      },
    },
    { retries: 1, delayMs: 0 },
  );
  assert.deepEqual(await batchD1.batch([]), [{ meta: { changes: 1 } }]);
  assert.equal(batchCalls, 2);

  let constraintCalls = 0;
  const constraintStatement = {
    bind() {
      return constraintStatement;
    },
    async run() {
      constraintCalls += 1;
      throw new Error('D1_ERROR: UNIQUE constraint failed: users.username');
    },
  };
  const constraintD1 = withD1Retry({ prepare: () => constraintStatement }, { retries: 3, delayMs: 0 });
  await assert.rejects(() => constraintD1.prepare('INSERT').bind().run(), /UNIQUE/);
  assert.equal(constraintCalls, 1);

  assert.equal(isTransientDbError(new Error('D1_ERROR: Network connection lost.')), true);
  assert.equal(isTransientDbError(new Error('SQLITE_BUSY: database is locked')), true);
  assert.equal(isTransientDbError(new Error('D1_ERROR: UNIQUE constraint failed: users.username')), false);
  assert.equal(isTransientDbError(new Error('no such table: rate_limit')), false);
  // 断続的に返りうるインフラ系の文言（一時扱いして再試行・503にする）
  assert.equal(isTransientDbError(new Error('attempt to write a readonly database')), true);
  assert.equal(isTransientDbError(new Error('D1 DB is unavailable')), true);
  assert.equal(isTransientDbError(new Error('connection terminated unexpectedly')), true);
  assert.equal(isTransientDbError(new Error('please try again later')), true);
  // 恒久的なエラーは引き続き再試行しない
  assert.equal(isTransientDbError(new Error('no such column: menus.position')), false);
  assert.equal(isTransientDbError(new Error('not authorized')), false);
});

test('d1-retry: 読み取りと書き込みで再試行回数を分けられる', async () => {
  let readCalls = 0;
  let writeCalls = 0;
  const flaky = {
    bind() {
      return flaky;
    },
    async all() {
      readCalls += 1;
      throw new Error('D1_ERROR: Network connection lost.');
    },
    async run() {
      writeCalls += 1;
      throw new Error('D1_ERROR: Network connection lost.');
    },
  };
  const d1 = withD1Retry({ prepare: () => flaky }, { retries: 2, writeRetries: 1, delayMs: 0 });
  await assert.rejects(() => d1.prepare('SELECT 1').bind().all());
  await assert.rejects(() => d1.prepare('INSERT').bind().run());
  assert.equal(readCalls, 3, '読み取りは初回+2回再試行');
  assert.equal(writeCalls, 2, '書き込みは初回+1回再試行');
});

test('worker: D1 の一時エラーは1回再試行し、回復すれば成功する', async () => {
  const d1 = makeD1();
  const token = await addUserWithSession(d1);
  d1.state.failures.push({
    match: 'FROM menus m',
    remaining: 1,
    error: new Error('D1_ERROR: Network connection lost.'),
  });

  const res = await worker.fetch(
    new Request('https://kondatecho.example/api/menus', {
      headers: { cookie: `kondatecho_session=${token}` },
    }),
    { DB: d1 },
  );
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).menus, []);
  assert.equal(d1.state.calls.filter((sql) => sql.includes('FROM menus m')).length, 2);
});

test('worker: D1 の一時エラーが続くときは 503 と再試行案内を返し、機密情報なしでログを残す', async () => {
  const d1 = makeD1();
  const token = await addUserWithSession(d1);
  d1.state.failures.push({
    match: 'FROM menus m',
    remaining: 10,
    error: new Error('D1_ERROR: Network connection lost.'),
  });
  const capture = captureConsoleError();
  try {
    const res = await worker.fetch(
      new Request('https://kondatecho.example/api/menus', {
        headers: { cookie: `kondatecho_session=${token}` },
      }),
      { DB: d1 },
    );
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.error, /一時的にデータベースに接続できませんでした/);
    assert.match(body.error, /もう一度お試しください/);

    const logText = capture.logs.join('\n');
    assert.match(logText, /\[worker\] request failed/);
    assert.match(logText, /"path":"\/api\/menus"/);
    assert.match(logText, /D1_ERROR/);
    assert.doesNotMatch(logText, new RegExp(token));
    assert.doesNotMatch(logText, /kondatecho_session/);
  } finally {
    capture.restore();
  }
});

// ---------- OpenAI の応答ストリーム読み取りエラー ----------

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

function erroringStreamResponse(error) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"choices":'));
        controller.error(error);
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

test('API: OpenAI の応答ストリームが途中で切れたら 502 を返す（500 にしない）', async (t) => {
  const app = await startApp({
    apiKey: 'sk-test',
    fetchImpl: async () => erroringStreamResponse(new TypeError('stream failed')),
  });
  t.after(() => app.close());

  const res = await app.request('/api/generate', { method: 'POST', body: {} });
  assert.equal(res.status, 502);
  assert.match(res.data.error, /OpenAI APIとの通信に失敗しました/);
  assert.doesNotMatch(res.data.error, /サーバーでエラーが発生しました/);
});

test('API: OpenAI の応答ストリームがタイムアウトしたら 504 を返す（500 にしない）', async (t) => {
  const app = await startApp({
    apiKey: 'sk-test',
    fetchImpl: async () => erroringStreamResponse(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
  });
  t.after(() => app.close());

  const res = await app.request('/api/generate', { method: 'POST', body: {} });
  assert.equal(res.status, 504);
  assert.match(res.data.error, /タイムアウト/);
  assert.doesNotMatch(res.data.error, /サーバーでエラーが発生しました/);
});

// ---------- 要望フォームの GitHub issue 失敗ログ ----------

function postFeedback(fields) {
  return new Request('https://kondatecho.example/feedback', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'same-origin',
    },
    body: new URLSearchParams(fields).toString(),
  });
}

test('worker: GitHub issue の作成に失敗しても要望は保存し、機密情報なしでログを残す', async () => {
  const d1 = makeD1();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('server error', { status: 500 });
  const capture = captureConsoleError();
  try {
    const res = await worker.fetch(
      postFeedback({
        kind: 'bug',
        body: 'ひみつの本文テキスト',
        name: 'はなこ',
        contact: 'secret-contact@example.com',
        page: '献立一覧',
      }),
      { DB: d1, GITHUB_TOKEN: 'ghp_secret_token_value' },
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /ありがとう、いただきました/);
    assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM feedback').get().n, 1);

    const logText = capture.logs.join('\n');
    assert.match(logText, /\[worker\] failed to create GitHub issue/);
    assert.match(logText, /"feedbackId":1/);
    assert.match(logText, /GitHub API error: 500/);
    assert.doesNotMatch(logText, /ghp_secret_token_value/);
    assert.doesNotMatch(logText, /ひみつの本文テキスト/);
    assert.doesNotMatch(logText, /secret-contact@example\.com/);
  } finally {
    capture.restore();
    globalThis.fetch = originalFetch;
    }
});
