import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { sha256Hex } from '../lib/auth.js';
import { openDb } from '../lib/db.js';
import {
  createFeedbackLimiter,
  normalizeFeedbackInput,
  renderAdminFeedbackPage,
  renderFeedbackPage,
  renderThanksPage,
} from '../lib/feedback.js';
import { PAGE_STYLE } from '../worker.js';
import worker, { feedbackLimiter } from '../worker.js';
import { createApp } from '../server.js';

// ---------- 入力チェック・連投制限 ----------

test('feedback: 種類・本文をチェックし、名前と連絡先は空でもよい', () => {
  const ok = normalizeFeedbackInput({ kind: 'request', body: ' 並びを変えたい ', name: '', contact: '', page: '献立一覧' });
  assert.deepEqual(ok, {
    kind: 'request',
    body: '並びを変えたい',
    name: '',
    contact: '',
    page: '献立一覧',
  });

  assert.throws(() => normalizeFeedbackInput({ kind: 'unknown', body: 'x' }), /種類を選んでください/);
  assert.throws(() => normalizeFeedbackInput({ kind: 'request', body: '   ' }), /本文を入力してください/);
  assert.throws(() => normalizeFeedbackInput({ kind: 'bug', body: 'あ'.repeat(2001) }), /2000文字以内/);
  assert.throws(() => normalizeFeedbackInput({ kind: 'bug', body: 'x', contact: 'a'.repeat(201) }), /連絡先は200文字以内/);
  assert.throws(() => normalizeFeedbackInput({ kind: 'bug', body: 'x', name: 'a'.repeat(101) }), /お名前は100文字以内/);
});

test('feedback: 連投制限は同じキーで max 回までで、時間が過ぎると戻る', () => {
  let now = 1000;
  const limiter = createFeedbackLimiter({ max: 2, windowMs: 1000, now: () => now });
  assert.equal(limiter.hit('a'), true);
  assert.equal(limiter.hit('a'), true);
  assert.equal(limiter.hit('a'), false);
  assert.equal(limiter.hit('b'), true);
  now += 1001;
  assert.equal(limiter.hit('a'), true);
});

test('feedback: 画面はやさしい日本語で、送信中の二重送信を止める', () => {
  const form = renderFeedbackPage({ style: PAGE_STYLE, page: '献立一覧' });
  assert.match(form, /action="\/feedback"/);
  assert.match(form, /要望/);
  assert.match(form, /不具合/);
  assert.match(form, /その他/);
  assert.match(form, /匿名/);
  assert.match(form, /id="feedbackPage" name="page" value="献立一覧"/);
  assert.match(form, /button\.disabled = true/);
  const thanks = renderThanksPage({ style: PAGE_STYLE });
  assert.match(thanks, /ありがとう、いただきました/);
  const admin = renderAdminFeedbackPage({
    style: PAGE_STYLE,
    entries: [{ id: 1, kind: 'bug', body: '<script>x</script>', name: '', contact: '', page: '献立一覧', userId: null, createdAt: new Date().toISOString() }],
  });
  assert.match(admin, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(admin, /<script>x<\/script>/);
});

// ---------- Workers 版 ----------

/** lib/db.js の SQLite を D1 と同じ呼び方で使えるようにする（テスト用） */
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
  `);
  const prepare = (sql) => {
    const statement = {
      args: [],
      bind(...args) {
        statement.args = args;
        return statement;
      },
      async first() {
        return sqlite.prepare(sql).get(...statement.args) ?? null;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...statement.args) };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...statement.args);
        return {
          meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) },
        };
      },
    };
    return statement;
  };
  return {
    sqlite,
    prepare,
    async batch(statements) {
      return Promise.all(statements.map((statement) => statement.run()));
    },
  };
}

async function addUserWithSession(d1, id, username) {
  d1.sqlite
    .prepare('INSERT INTO users (id, username, password_hash, salt, iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, username, 'hash', 'salt', 1, new Date().toISOString());
  const token = `token-${id}`;
  const now = new Date();
  d1.sqlite
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(await sha256Hex(token), id, now.toISOString(), new Date(now.getTime() + 86400_000).toISOString());
  return token;
}

function postFeedback(fields, headers = {}) {
  return new Request('https://kondatecho.example/feedback', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

test('worker: 要望フォームはログインなしで開け、送信元のページを添えて保存する', async () => {
  feedbackLimiter.reset();
  const d1 = makeD1();
  const getRes = await worker.fetch(new Request('https://kondatecho.example/feedback?page=' + encodeURIComponent('こんだて帖: 新しい献立')), { DB: d1 });
  assert.equal(getRes.status, 200);
  const html = await getRes.text();
  assert.match(html, /要望・不具合をおしらせ/);
  assert.match(html, /こんだて帖: 新しい献立/);
  assert.ok(getRes.headers.getSetCookie().some((c) => c.startsWith('kondatecho_feedback_visitor=')));

  const res = await worker.fetch(
    postFeedback(
      { kind: 'bug', body: '保存ボタンが反応しない', name: '', contact: '', page: 'こんだて帖: 新しい献立' },
      { cookie: 'kondatecho_feedback_visitor=abc' },
    ),
    { DB: d1 },
  );
  assert.equal(res.status, 200);
  assert.match(await res.text(), /ありがとう、いただきました/);

  const rows = d1.sqlite.prepare('SELECT kind, body, name, contact, page, user_id AS userId FROM feedback').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'bug');
  assert.equal(rows[0].body, '保存ボタンが反応しない');
  assert.equal(rows[0].name, '');
  assert.equal(rows[0].contact, '');
  assert.equal(rows[0].page, 'こんだて帖: 新しい献立');
  assert.equal(rows[0].userId, null);
});

test('worker: 本文が空なら保存せず、やさしいエラーを返す', async () => {
  feedbackLimiter.reset();
  const d1 = makeD1();
  const res = await worker.fetch(
    postFeedback({ kind: 'request', body: '   ' }, { cookie: 'kondatecho_feedback_visitor=empty' }),
    { DB: d1 },
  );
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /本文を入力してください/);
  assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM feedback').get().n, 0);
});

test('worker: 同じ相手からの連投は10分間に5件まで', async () => {
  feedbackLimiter.reset();
  const d1 = makeD1();
  const cookie = 'kondatecho_feedback_visitor=burst';
  for (let i = 0; i < 5; i += 1) {
    const res = await worker.fetch(postFeedback({ kind: 'other', body: `テスト ${i}` }, { cookie }), { DB: d1 });
    assert.equal(res.status, 200);
  }
  const blocked = await worker.fetch(postFeedback({ kind: 'other', body: '6件目' }, { cookie }), { DB: d1 });
  assert.equal(blocked.status, 429);
  assert.match(await blocked.text(), /短い間に何度も送信できません/);
  assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM feedback').get().n, 5);
  feedbackLimiter.reset();
});

test('worker: ログイン中の送信は user_id を残す', async () => {
  feedbackLimiter.reset();
  const d1 = makeD1();
  const token = await addUserWithSession(d1, 1, 'hanako@example.com');
  const res = await worker.fetch(
    postFeedback(
      { kind: 'request', body: 'ログイン中に送る', name: 'はなこ', contact: 'hanako@example.com', page: '献立一覧' },
      { cookie: `kondatecho_session=${token}` },
    ),
    { DB: d1 },
  );
  assert.equal(res.status, 200);
  const row = d1.sqlite.prepare('SELECT name, contact, user_id AS userId FROM feedback').get();
  assert.equal(row.name, 'はなこ');
  assert.equal(row.contact, 'hanako@example.com');
  assert.equal(row.userId, 1);
});

test('worker: 要望一覧は管理者（最初のアカウント）だけが読める', async () => {
  const d1 = makeD1();
  const adminToken = await addUserWithSession(d1, 1, 'admin@example.com');
  const otherToken = await addUserWithSession(d1, 2, 'other@example.com');
  d1.sqlite
    .prepare('INSERT INTO feedback (kind, body, name, contact, page, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('request', '一覧に見えてほしい', 'はなこ', 'hanako@example.com', '献立一覧', null, new Date().toISOString());

  // 未ログインはログイン画面へ
  const anon = await worker.fetch(new Request('https://kondatecho.example/admin/feedback'), { DB: d1 });
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/login');

  // 管理者でないアカウントは見られない
  const forbidden = await worker.fetch(
    new Request('https://kondatecho.example/admin/feedback', { headers: { cookie: `kondatecho_session=${otherToken}` } }),
    { DB: d1 },
  );
  assert.equal(forbidden.status, 403);
  assert.match(await forbidden.text(), /管理者だけが見られます/);

  // 最初のアカウントは見られる
  const ok = await worker.fetch(
    new Request('https://kondatecho.example/admin/feedback', { headers: { cookie: `kondatecho_session=${adminToken}` } }),
    { DB: d1 },
  );
  assert.equal(ok.status, 200);
  const html = await ok.text();
  assert.match(html, /一覧に見えてほしい/);
  assert.match(html, /hanako@example.com/);
  assert.match(html, /献立一覧/);

  // ADMIN_EMAIL に指定されたアカウントも管理者になれる
  const byEnv = await worker.fetch(
    new Request('https://kondatecho.example/admin/feedback', { headers: { cookie: `kondatecho_session=${otherToken}` } }),
    { DB: d1, ADMIN_EMAIL: 'OTHER@example.com' },
  );
  assert.equal(byEnv.status, 200);

  // アプリの設定にも管理者かどうかが入る
  const config = await worker.fetch(
    new Request('https://kondatecho.example/api/config', { headers: { cookie: `kondatecho_session=${adminToken}` } }),
    { DB: d1 },
  );
  assert.equal((await config.json()).admin, true);
});

test('worker: ログイン画面と新規登録画面から要望フォームを開ける', async () => {
  const login = await worker.fetch(new Request('https://kondatecho.example/login'), {});
  assert.match(await login.text(), /href="\/feedback\?page=/);
  const signup = await worker.fetch(new Request('https://kondatecho.example/signup'), {});
  assert.match(await signup.text(), /href="\/feedback\?page=/);
});

// ---------- ローカル版（Node） ----------

test('server: ローカル版でも要望を送って一覧で読める', async (t) => {
  const app = createApp({ dbPath: ':memory:' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const getRes = await fetch(base + '/feedback');
  assert.equal(getRes.status, 200);
  assert.match(await getRes.text(), /要望・不具合をおしらせ/);

  const res = await fetch(base + '/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin' },
    body: new URLSearchParams({ kind: 'request', body: 'ローカル版テスト', page: '献立一覧' }).toString(),
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /ありがとう、いただきました/);

  const admin = await fetch(base + '/admin/feedback');
  assert.equal(admin.status, 200);
  assert.match(await admin.text(), /ローカル版テスト/);
});

test('worker: Cookie のない匿名送信者は共有カウンターを使わない', async () => {
  feedbackLimiter.reset();
  const d1 = makeD1();
  // Cookie なしで 6 件送っても、それぞれ固有キーなので全て成功する
  for (let i = 0; i < 6; i += 1) {
    const res = await worker.fetch(
      postFeedback({ kind: 'other', body: `cookieless ${i}` }, {}),
      { DB: d1 },
    );
    assert.equal(res.status, 200, `cookieless ${i}`);
  }
  assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM feedback').get().n, 6);
  feedbackLimiter.reset();
});
