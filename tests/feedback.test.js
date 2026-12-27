import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { sha256Hex } from '../lib/auth.js';
import { createFeedback, getFeedback, listFeedback, openDb, setFeedbackIssue } from '../lib/db.js';
import { feedbackIssueInfo, createFeedbackIssue } from '../lib/github.js';
import {
  createFeedbackLimiter,
  normalizeFeedbackInput,
  renderAdminFeedbackPage,
  renderFeedbackPage,
  renderThanksPage,
} from '../lib/feedback.js';
import { PAGE_STYLE } from '../worker.js';
import worker from '../worker.js';
import { createApp, localFeedbackLimiter } from '../server.js';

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

test('feedback: 連投制限は同じキーで max 回までで、時間が過ぎると戻る', async () => {
  let now = 1000;
  const limiter = createFeedbackLimiter({ max: 2, windowMs: 1000, now: () => now });
  assert.equal(await limiter.hit('a'), true);
  assert.equal(await limiter.hit('a'), true);
  assert.equal(await limiter.hit('a'), false);
  assert.equal(await limiter.hit('b'), true);
  now += 1001;
  assert.equal(await limiter.hit('a'), true);
});

test('feedback: d1 を渡した連投制限は別インスタンスでも同じカウンタを使う', async () => {
  const d1 = makeD1();
  const limiterA = createFeedbackLimiter({ max: 2, windowMs: 60 * 1000, d1 });
  const limiterB = createFeedbackLimiter({ max: 2, windowMs: 60 * 1000, d1 });
  assert.equal(await limiterA.hit('k'), true);
  assert.equal(await limiterA.hit('k'), true);
  assert.equal(await limiterA.hit('k'), false);
  // limiterB は limiterA と同じ D1 カウンタを見るので、まだ制限される
  assert.equal(await limiterB.hit('k'), false);
});

test('feedback: 連投制限はキー数に上限があり、期限切れのキーを掃除する', async () => {
  let now = 0;
  const limiter = createFeedbackLimiter({ max: 1, windowMs: 1000, maxKeys: 2, now: () => now });
  assert.equal(await limiter.hit('a'), true);
  assert.equal(await limiter.hit('a'), false);
  assert.equal(await limiter.hit('b'), true);
  // 上限に達した新しいキーは記録せずに通すが、既存キーの制限は壊さない
  assert.equal(await limiter.hit('c'), true);
  assert.equal(await limiter.hit('a'), false);
  // 時間が過ぎると期限切れを掃除して、新しいキーを記録できる
  now += 1001;
  assert.equal(await limiter.hit('c'), true);
  assert.equal(await limiter.hit('c'), false);
});

test('feedback: 管理者一覧は https 以外の issue URL をリンクにしない', () => {
  const html = renderAdminFeedbackPage({
    style: PAGE_STYLE,
    entries: [{
      id: 1,
      kind: 'bug',
      body: 'x',
      name: '',
      contact: '',
      page: '',
      userId: null,
      createdAt: new Date().toISOString(),
      issueUrl: 'javascript:alert(1)',
    }],
  });
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /issue 作成済み/);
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
    CREATE TABLE IF NOT EXISTS rate_limit (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      window_start INTEGER NOT NULL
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
});

test('worker: ログイン中の送信は user_id を残す', async () => {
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

test('worker: 要望一覧は ADMIN_EMAIL に一致するアカウントだけが読める', async () => {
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

  // ADMIN_EMAIL 未設定のとき、最初のアカウントでも管理者にはならない
  const firstNotAdmin = await worker.fetch(
    new Request('https://kondatecho.example/admin/feedback', { headers: { cookie: `kondatecho_session=${adminToken}` } }),
    { DB: d1 },
  );
  assert.equal(firstNotAdmin.status, 403);
  assert.match(await firstNotAdmin.text(), /管理者だけが見られます/);

  // ADMIN_EMAIL に一致するアカウントは見られる
  const ok = await worker.fetch(
    new Request('https://kondatecho.example/admin/feedback', { headers: { cookie: `kondatecho_session=${adminToken}` } }),
    { DB: d1, ADMIN_EMAIL: 'admin@example.com' },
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
    { DB: d1, ADMIN_EMAIL: 'admin@example.com' },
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

test('server: ローカル版も同じ相手の連投を10分間に5件までに制限する', async (t) => {
  localFeedbackLimiter.reset();
  const app = createApp({ dbPath: ':memory:' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    localFeedbackLimiter.reset();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) =>
    fetch(base + '/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin' },
      body: new URLSearchParams({ kind: 'other', body }).toString(),
    });
  for (let i = 0; i < 5; i += 1) {
    const res = await post(`ローカル ${i}`);
    assert.equal(res.status, 200, `post ${i}`);
  }
  const blocked = await post('6件目');
  assert.equal(blocked.status, 429);
  assert.match(await blocked.text(), /短い間に何度も送信できません/);
});

// ---------- GitHub issue 作成 ----------

async function mockGitHubFetch(calls) {
  let n = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    n += 1;
    return new Response(JSON.stringify({ html_url: `https://github.com/neoenox/kondatecho/issues/${n}` }), { status: 201 });
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

async function setupAdminFeedback() {
  const d1 = makeD1();
  const token = await addUserWithSession(d1, 1, 'admin@example.com');
  d1.sqlite
    .prepare('INSERT INTO feedback (kind, body, name, contact, page, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('request', '買い物リストを変えたい', '', '', '献立一覧', null, new Date().toISOString());
  return { d1, token };
}

test('github: issue のタイトル・本文・ラベルを作る', () => {
  const info = feedbackIssueInfo({
    kind: 'bug',
    body: '保存ボタンが反応しない\n2行目',
    name: 'はなこ',
    contact: 'h@example.com',
    page: '献立一覧',
    createdAt: '2026-12-21T00:00:00Z',
  });
  assert.equal(info.title, '[不具合] 保存ボタンが反応しない');
  assert.match(info.body, /種類: 不具合/);
  assert.match(info.body, /本文: 保存ボタンが反応しない/);
  assert.match(info.body, /2行目/);
  assert.match(info.body, /お名前: はなこ/);
  assert.match(info.body, /連絡先: h@example.com/);
  assert.match(info.body, /送信元: 献立一覧/);
  assert.match(info.body, /送信日時: 2026-12-21T00:00:00Z/);
  assert.deepEqual(info.labels, ['bug']);
});

test('github: createFeedbackIssue は https 以外の URL を返す応答を拒否する', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ html_url: 'javascript:alert(1)' }), { status: 201 });
  try {
    await assert.rejects(() => createFeedbackIssue({ kind: 'request', body: 'x' }, 'tok'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('github: createFeedbackIssue は GitHub API に issue を作る（モック）', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(JSON.stringify({ html_url: 'https://github.com/neoenox/kondatecho/issues/9' }), { status: 201 });
  };
  try {
    const entry = { kind: 'request', body: '買い物リストを変えたい', name: '', contact: '', page: '献立一覧', createdAt: '2026-12-21T00:00:00Z' };
    const issue = await createFeedbackIssue(entry, 'tok');
    assert.equal(issue.url, 'https://github.com/neoenox/kondatecho/issues/9');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes('api.github.com/repos/neoenox/kondatecho/issues'));
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer tok');
    const payload = JSON.parse(calls[0].options.body);
    assert.equal(payload.title, '[要望] 買い物リストを変えたい');
    assert.equal(payload.labels[0], 'feedback');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker: GITHUB_TOKEN があれば送信時に GitHub issue を作る', async () => {
  const d1 = makeD1();
  const calls = [];
  const restore = await mockGitHubFetch(calls);
  try {
    const res = await worker.fetch(
      postFeedback({ kind: 'request', body: '買い物リストを変えたい', name: '', contact: '', page: '献立一覧' }, {}),
      { DB: d1, GITHUB_TOKEN: 'tok' },
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /ありがとう、いただきました/);
    const rows = d1.sqlite.prepare('SELECT issue_url AS issueUrl FROM feedback').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].issueUrl, 'https://github.com/neoenox/kondatecho/issues/1');
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

test('worker: GitHub issue の自動作成は送信者ごとに 1 件 / 10 分で制限される', async () => {
  const d1 = makeD1();
  const calls = [];
  const restore = await mockGitHubFetch(calls);
  try {
    const postOne = (body) => worker.fetch(
      postFeedback({ kind: 'request', body }, {}),
      { DB: d1, GITHUB_TOKEN: 'tok' },
    );
    const first = await postOne('1つ目');
    assert.equal(first.status, 200);
    const second = await postOne('2つ目');
    assert.equal(second.status, 200);
    assert.equal(calls.length, 1);
    const rows = d1.sqlite.prepare('SELECT issue_url AS issueUrl FROM feedback').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].issueUrl, 'https://github.com/neoenox/kondatecho/issues/1');
    assert.equal(rows[1].issueUrl, null);
  } finally {
    restore();
  }
});

test('worker: GITHUB_TOKEN が無いときは issue を作らない（要望は保存される）', async () => {
  const d1 = makeD1();
  const res = await worker.fetch(
    postFeedback({ kind: 'request', body: '買い物リストを変えたい', name: '', contact: '', page: '献立一覧' }, {}),
    { DB: d1 },
  );
  assert.equal(res.status, 200);
  assert.match(await res.text(), /ありがとう、いただきました/);
  const rows = d1.sqlite.prepare('SELECT issue_url AS issueUrl FROM feedback').all();
  assert.equal(rows[0].issueUrl, null);
});

test('worker: GitHub API が失敗しても要望は保存され、thanks 画面で終わる', async () => {
  const d1 = makeD1();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('server error', { status: 500 });
  try {
    const res = await worker.fetch(
      postFeedback({ kind: 'request', body: '買い物リストを変えたい', name: '', contact: '', page: '献立一覧' }, {}),
      { DB: d1, GITHUB_TOKEN: 'tok' },
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /ありがとう、いただきました/);
    const rows = d1.sqlite.prepare('SELECT issue_url AS issueUrl FROM feedback').all();
    assert.equal(rows[0].issueUrl, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker: 管理者一覧は issue 未作成の印と言うボタンを見せる', async () => {
  const { d1, token } = await setupAdminFeedback();
  const res = await worker.fetch(
    new Request('https://kondatecho.example/admin/feedback', { headers: { cookie: `kondatecho_session=${token}` } }),
    { DB: d1, ADMIN_EMAIL: 'admin@example.com' },
  );
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /issue 未作成/);
  assert.match(html, /\/admin\/feedback\/1\/issue/);
  assert.match(html, /issue を作る/);
});

test('worker: issue 作成済みの要望はリンクと言うボタンを見せる', async () => {
  const { d1, token } = await setupAdminFeedback();
  d1.sqlite.prepare('UPDATE feedback SET issue_url = ? WHERE id = 1').run('https://github.com/neoenox/kondatecho/issues/3');
  const res = await worker.fetch(
    new Request('https://kondatecho.example/admin/feedback', { headers: { cookie: `kondatecho_session=${token}` } }),
    { DB: d1, ADMIN_EMAIL: 'admin@example.com' },
  );
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /issue 作成済み/);
  assert.match(html, /GitHub issue を開く/);
  assert.match(html, /\/admin\/feedback\/1\/resend/);
  assert.match(html, /再送/);
});

test('worker: 管理者の一覧から issue を作るボタンで GitHub issue を作る', async () => {
  const { d1, token } = await setupAdminFeedback();
  const calls = [];
  const restore = await mockGitHubFetch(calls);
  try {
    const res = await worker.fetch(
      new Request('https://kondatecho.example/admin/feedback/1/issue', {
        method: 'POST',
        headers: { cookie: `kondatecho_session=${token}` },
      }),
      { DB: d1, ADMIN_EMAIL: 'admin@example.com', GITHUB_TOKEN: 'tok' },
    );
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/admin/feedback');
    const rows = d1.sqlite.prepare('SELECT issue_url AS issueUrl FROM feedback').all();
    assert.equal(rows[0].issueUrl, 'https://github.com/neoenox/kondatecho/issues/1');
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

test('worker: すでに issue がある場合は issue ボタンでは作らない', async () => {
  const { d1, token } = await setupAdminFeedback();
  d1.sqlite.prepare('UPDATE feedback SET issue_url = ? WHERE id = 1').run('https://github.com/neoenox/kondatecho/issues/3');
  const res = await worker.fetch(
    new Request('https://kondatecho.example/admin/feedback/1/issue', {
      method: 'POST',
      headers: { cookie: `kondatecho_session=${token}` },
    }),
    { DB: d1, ADMIN_EMAIL: 'admin@example.com', GITHUB_TOKEN: 'tok' },
  );
  assert.equal(res.status, 302);
  const rows = d1.sqlite.prepare('SELECT issue_url AS issueUrl FROM feedback').all();
  assert.equal(rows[0].issueUrl, 'https://github.com/neoenox/kondatecho/issues/3');
});

test('worker: 再送ボタンで issue を再作成できる', async () => {
  const { d1, token } = await setupAdminFeedback();
  const calls = [];
  const restore = await mockGitHubFetch(calls);
  try {
    const post = (path) => new Request(`https://kondatecho.example${path}`, {
      method: 'POST',
      headers: { cookie: `kondatecho_session=${token}` },
    });
    const first = await worker.fetch(post('/admin/feedback/1/issue'), { DB: d1, ADMIN_EMAIL: 'admin@example.com', GITHUB_TOKEN: 'tok' });
    assert.equal(first.status, 302);
    assert.equal(calls.length, 1);
    const res = await worker.fetch(post('/admin/feedback/1/resend'), { DB: d1, ADMIN_EMAIL: 'admin@example.com', GITHUB_TOKEN: 'tok' });
    assert.equal(res.status, 302);
    assert.equal(calls.length, 2);
    const rows = d1.sqlite.prepare('SELECT issue_url AS issueUrl FROM feedback').all();
    assert.equal(rows[0].issueUrl, 'https://github.com/neoenox/kondatecho/issues/2');
  } finally {
    restore();
  }
});

test('db: getFeedback / setFeedbackIssue で issue URL を保存・取得できる', () => {
  const db = openDb(':memory:');
  const saved = createFeedback(db, { kind: 'request', body: 'テスト', name: '', contact: '', page: '献立一覧' }, null);
  assert.equal(getFeedback(db, saved.id).body, 'テスト');
  assert.equal(getFeedback(db, saved.id).issueUrl, null);
  assert.equal(getFeedback(db, saved.id + 999), null);
  setFeedbackIssue(db, saved.id, 'https://github.com/neoenox/kondatecho/issues/1');
  assert.equal(getFeedback(db, saved.id).issueUrl, 'https://github.com/neoenox/kondatecho/issues/1');
  const list = listFeedback(db);
  assert.equal(list[0].issueUrl, 'https://github.com/neoenox/kondatecho/issues/1');
});

test('worker: クロスサイトからの管理者 issue 作成 POST は拒否する', async () => {
  const { d1, token } = await setupAdminFeedback();
  const calls = [];
  const restore = await mockGitHubFetch(calls);
  try {
    const res = await worker.fetch(
      new Request('https://kondatecho.example/admin/feedback/1/issue', {
        method: 'POST',
        headers: { cookie: `kondatecho_session=${token}`, 'sec-fetch-site': 'cross-site' },
      }),
      { DB: d1, GITHUB_TOKEN: 'tok' },
    );
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
    const row = d1.sqlite.prepare('SELECT issue_url AS issueUrl FROM feedback WHERE id = 1').get();
    assert.equal(row.issueUrl, null);
  } finally {
    restore();
  }
});

test('worker: Cookie も IP もない匿名送信者は共通カウンターで制限される', async () => {
  const d1 = makeD1();
  // Cookie も IP もないリクエストは共通キーで制限される
  for (let i = 0; i < 5; i += 1) {
    const res = await worker.fetch(
      postFeedback({ kind: 'other', body: `cookieless ${i}` }, {}),
      { DB: d1 },
    );
    assert.equal(res.status, 200, `cookieless ${i}`);
  }
  const blocked = await worker.fetch(
    postFeedback({ kind: 'other', body: '6件目' }, {}),
    { DB: d1 },
  );
  assert.equal(blocked.status, 429);
  assert.match(await blocked.text(), /短い間に何度も送信できません/);
  assert.equal(d1.sqlite.prepare('SELECT COUNT(*) AS n FROM feedback').get().n, 5);
});

test('worker: IP が違えば匿名の連投制限は別々に効く', async () => {
  const d1 = makeD1();
  const ipA = '1.2.3.4';
  const ipB = '5.6.7.8';
  // IP A は 5 件まで
  for (let i = 0; i < 5; i += 1) {
    const res = await worker.fetch(
      postFeedback({ kind: 'other', body: `ipA ${i}` }, { 'cf-connecting-ip': ipA }),
      { DB: d1 },
    );
    assert.equal(res.status, 200, `ipA ${i}`);
  }
  const blockedA = await worker.fetch(
    postFeedback({ kind: 'other', body: 'ipA 6件目' }, { 'cf-connecting-ip': ipA }),
    { DB: d1 },
  );
  assert.equal(blockedA.status, 429);
  // IP B は別のカウンターなので 1 件送れる
  const resB = await worker.fetch(
    postFeedback({ kind: 'other', body: 'ipB 1件目' }, { 'cf-connecting-ip': ipB }),
    { DB: d1 },
  );
  assert.equal(resB.status, 200);
});
