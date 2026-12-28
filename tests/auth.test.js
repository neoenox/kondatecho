import test from 'node:test';
import assert from 'node:assert/strict';

import { fromHex, hashPassword, randomHex, safeEqualHex, sha256Hex, toHex } from '../lib/auth.js';
import { createSession, getUserBySession, SESSION_DAYS, SESSION_MS, verifyLogin } from '../lib/accounts.js';
import worker from '../worker.js';

test('auth: hex 変換とランダム値', () => {
  const hex = randomHex(16);
  assert.match(hex, /^[0-9a-f]{32}$/);
  assert.equal(toHex(fromHex(hex)), hex);
  assert.notEqual(randomHex(16), hex);
});

test('auth: PBKDF2 ハッシュは同じ入力で一致し、違えば一致しない', async () => {
  const salt = randomHex(16);
  const a = await hashPassword('correct horse', salt);
  const b = await hashPassword('correct horse', salt);
  const c = await hashPassword('wrong', salt);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 64);
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('auth: safeEqualHex は長さや内容の違いを false にする', () => {
  assert.equal(safeEqualHex('abcd', 'abcd'), true);
  assert.equal(safeEqualHex('abcd', 'abce'), false);
  assert.equal(safeEqualHex('abcd', 'abc'), false);
  assert.equal(safeEqualHex(null, 'abc'), false);
});

/** user / session の問い合わせだけを扱う、テスト用の小さな D1 もどき */
function makeFakeD1(initialUsers = []) {
  const users = initialUsers.map((u) => ({ ...u }));
  const sessions = new Map();
  const rateLimit = new Map();
  let nextUserId = users.reduce((max, u) => Math.max(max, u.id), 0) + 1;
  let sessionUpdates = 0;
  return {
    users,
    sessions,
    get sessionUpdates() {
      return sessionUpdates;
    },
    prepare(sql) {
      const statement = {
        args: [],
        bind(...args) {
          statement.args = args;
          return statement;
        },
        async first() {
          if (sql.includes('FROM users WHERE username')) {
            return users.find((u) => u.username === statement.args[0]) ?? null;
          }
          if (sql.includes('FROM sessions s JOIN users u')) {
            const [hash, nowIso] = statement.args;
            const session = sessions.get(hash);
            if (!session || session.expiresAt <= nowIso) return null;
            const user = users.find((u) => u.id === session.userId);
            return user ? { id: user.id, username: user.username, expiresAt: session.expiresAt } : null;
          }
          if (sql.startsWith('SELECT COUNT(*) AS n FROM users')) return { n: users.length };
          return null;
        },
        async run() {
          if (sql.startsWith('INSERT INTO users')) {
            const [username, passwordHash, salt, iterations, createdAt] = statement.args;
            if (users.some((u) => u.username === username)) return Promise.reject(new Error('UNIQUE constraint failed'));
            const id = nextUserId++;
            users.push({ id, username, passwordHash, salt, iterations, createdAt });
            return { meta: { last_row_id: id } };
          }
          if (sql.startsWith('INSERT INTO sessions')) {
            const [tokenHash, userId, , expiresAt] = statement.args;
            sessions.set(tokenHash, { userId, expiresAt });
            return {};
          }
          if (sql.startsWith('DELETE FROM sessions WHERE expires_at <')) {
            const cutoff = statement.args[0];
            for (const [hash, session] of sessions) {
              if (session.expiresAt < cutoff) sessions.delete(hash);
            }
            return {};
          }
          if (sql.startsWith('DELETE FROM sessions WHERE token_hash')) {
            sessions.delete(statement.args[0]);
            return {};
          }
          if (sql.startsWith('INSERT INTO rate_limit')) {
            // VALUES (?, 0, ?) なので bind されるのは key と window_start だけ
            const [key, windowStart] = statement.args;
            if (!rateLimit.has(key)) rateLimit.set(key, { count: 0, window_start: Number(windowStart) });
            return {};
          }
          if (sql.startsWith('UPDATE rate_limit SET count = 0')) {
            const [windowStart, key, now, windowMs] = statement.args;
            const row = rateLimit.get(key);
            if (row && now - row.window_start >= windowMs) {
              row.count = 0;
              row.window_start = windowStart;
            }
            return {};
          }
          if (sql.startsWith('UPDATE rate_limit SET count = count + 1')) {
            const [key, max] = statement.args;
            const row = rateLimit.get(key);
            if (row && row.count < max) {
              row.count += 1;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          if (sql.startsWith('DELETE FROM rate_limit')) {
            rateLimit.clear();
            return {};
          }
          if (sql.startsWith('UPDATE sessions SET expires_at')) {
            sessionUpdates++;
            const [expiresAt, tokenHash] = statement.args;
            const session = sessions.get(tokenHash);
            if (session) session.expiresAt = expiresAt;
            return {};
          }
          return {};
        },
      };
      return statement;
    },
  };
}

async function makeUser(id, username, password) {
  const salt = randomHex(16);
  const passwordHash = await hashPassword(password, salt, 50000);
  return { id, username, salt, iterations: 50000, passwordHash };
}

function postForm(path, fields) {
  return new Request(`https://kondatecho.example${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' },
    body: new URLSearchParams(fields).toString(),
  });
}

test('worker: ログイン画面は自動フォーカス・パスワード表示切り替え・再発行不可の案内がある', async () => {
  const res = await worker.fetch(new Request('https://kondatecho.example/login'), {});
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /action="\/login"/);
  assert.match(html, /type="email"/);
  assert.match(html, /inputmode="email"/);
  assert.match(html, /autocomplete="username"/);
  assert.match(html, /autocomplete="current-password"/);
  assert.match(html, /メールアドレス/);
  assert.match(html, /autofocus/);
  assert.match(html, /enterkeyhint="done"/);
  assert.match(html, /id="toggle-password"/);
  assert.match(html, /表示する/);
  assert.match(html, /#2f5d46/);
  assert.match(html, /パスワードの再発行はできません/);
  assert.match(html, /href="\/signup"/);
});

test('worker: 新規登録画面はメールアドレス欄と new-password を出し、招待コード欄は出さない', async () => {
  const res = await worker.fetch(new Request('https://kondatecho.example/signup'), { SIGNUP_CODE: 'secret' });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /type="email"/);
  assert.match(html, /inputmode="email"/);
  assert.match(html, /autocomplete="email"/);
  assert.match(html, /メールアドレス/);
  assert.match(html, /autocomplete="new-password"/);
  assert.match(html, /autofocus/);
  assert.doesNotMatch(html, /id="code"/);
  assert.doesNotMatch(html, /招待コード/);
  assert.doesNotMatch(html, /autocomplete="current-password"/);
});

test('worker: メールアドレスで新規登録でき、正規化して保存し招待コードは要求しない', async () => {
  const db = makeFakeD1();
  const res = await worker.fetch(
    postForm('/signup', { username: '  Hanako@Example.com ', password: 'correct horse' }),
    { DB: db, SIGNUP_CODE: 'secret' },
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  assert.equal(db.users.length, 1);
  assert.equal(db.users[0].username, 'hanako@example.com');
  const cookies = res.headers.getSetCookie();
  assert.ok(cookies.some((c) => c.startsWith('kondatecho_session=')));
  assert.ok(cookies.some((c) => c.startsWith('kondatecho_last_username=hanako%40example.com')));
});

test('worker: ADMIN_EMAIL を設定したとき、最初の登録は管理者のメールアドレスだけ', async () => {
  const db = makeFakeD1();
  // 管理者未作成のときは他のメールアドレスの登録は拒否される
  const res = await worker.fetch(
    postForm('/signup', { username: 'hanako@example.com', password: 'correct horse' }),
    { DB: db, ADMIN_EMAIL: 'admin@example.com' },
  );
  assert.equal(res.status, 400);
  assert.match(await res.text(), /最初のアカウントは管理者のメールアドレス/);
  assert.equal(db.users.length, 0);

  // 管理者のメールアドレスで登録すると作れる
  const ok = await worker.fetch(
    postForm('/signup', { username: 'admin@example.com', password: 'correct horse' }),
    { DB: db, ADMIN_EMAIL: 'admin@example.com' },
  );
  assert.equal(ok.status, 302);
  assert.equal(db.users.length, 1);

  // 管理者登録後に他のメールアドレスでも登録できる
  const other = await worker.fetch(
    postForm('/signup', { username: 'hanako@example.com', password: 'correct horse' }),
    { DB: db, ADMIN_EMAIL: 'admin@example.com' },
  );
  assert.equal(other.status, 302);
  assert.equal(db.users.length, 2);
});

test('worker: メール形式でないと新規登録できない', async () => {
  const db = makeFakeD1();
  for (const bad of ['hanako_1', 'hanako@', '@example.com', 'hanako@example', 'hanako @example.com']) {
    const res = await worker.fetch(postForm('/signup', { username: bad, password: 'correct horse' }), { DB: db });
    assert.equal(res.status, 400, bad);
    const html = await res.text();
    assert.match(html, /メールアドレスの形式で入力してください/);
  }
  assert.equal(db.users.length, 0);
});

test('worker: 大文字小文字が違うメールアドレスでもログインできる', async () => {
  const db = makeFakeD1();
  const signup = await worker.fetch(
    postForm('/signup', { username: 'Hanako@Example.com', password: 'correct horse' }),
    { DB: db },
  );
  assert.equal(signup.status, 302);
  const res = await worker.fetch(
    postForm('/login', { username: '  HANAKO@example.COM ', password: 'correct horse' }),
    { DB: db },
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
});

test('worker: 以前のユーザー名でもログインできる', async () => {
  const db = makeFakeD1([await makeUser(1, 'hanako_1', 'correct horse')]);
  const res = await worker.fetch(
    postForm('/login', { username: 'hanako_1', password: 'correct horse' }),
    { DB: db },
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
});

test('worker: 前回のメールアドレスを Cookie から自動入力し、失敗時は見やすくエラーを出す', async () => {
  const getRes = await worker.fetch(
    new Request('https://kondatecho.example/login', { headers: { cookie: 'kondatecho_last_username=hanako%40example.com' } }),
    {},
  );
  assert.match(await getRes.text(), /value="hanako@example.com"/);

  const db = makeFakeD1();
  const res = await worker.fetch(postForm('/login', { username: '<b>', password: 'wrongpass' }), { DB: db });
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /role="alert"/);
  assert.match(html, /メールアドレスまたはパスワードが違います/);
  assert.match(html, /value="&lt;b&gt;"/);
  assert.equal(res.headers.getSetCookie().length, 0);
});

test('worker: ログイン成功で90日のセッションと1年間保持するメールアドレス Cookie を発行する', async () => {
  const db = makeFakeD1([await makeUser(1, 'hanako@example.com', 'correct horse')]);
  const res = await worker.fetch(
    postForm('/login', { username: 'Hanako@Example.com', password: 'correct horse' }),
    { DB: db },
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  const cookies = res.headers.getSetCookie();
  const sessionCookie = cookies.find((c) => c.startsWith('kondatecho_session='));
  const usernameCookie = cookies.find((c) => c.startsWith('kondatecho_last_username='));
  assert.ok(sessionCookie);
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, new RegExp(`Max-Age=${SESSION_DAYS * 24 * 60 * 60}`));
  assert.ok(usernameCookie);
  assert.match(usernameCookie, /kondatecho_last_username=hanako%40example.com/);
  assert.match(usernameCookie, new RegExp(`Max-Age=${365 * 24 * 60 * 60}`));
  assert.match(usernameCookie, /HttpOnly/);
  const stored = [...db.sessions.values()][0];
  const days = (new Date(stored.expiresAt).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
  assert.ok(days > SESSION_DAYS - 0.1 && days <= SESSION_DAYS + 0.01);
});

test('worker: ログアウトしても最後のメールアドレス Cookie は残す', async () => {
  const res = await worker.fetch(
    new Request('https://kondatecho.example/logout', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin' },
    }),
    { DB: makeFakeD1() },
  );
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login');
  const cookies = res.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^kondatecho_session=;.*Max-Age=0/);
});

test('accounts: セッションは使うたびに期限を延長し、1日以内の連続アクセスでは書き込まない', async () => {
  assert.equal(SESSION_DAYS, 90);
  const db = makeFakeD1([await makeUser(1, 'hanako_1', 'correct horse')]);
  const token = await createSession(db, 1);
  assert.equal(db.sessions.size, 1);

  // 作った直後は延長しない
  const fresh = await getUserBySession(db, token);
  assert.equal(fresh.id, 1);
  assert.equal(fresh.username, 'hanako_1');
  assert.equal(fresh.renewed, false);
  assert.equal(db.sessionUpdates, 0);

  // 残りが89日を切ったら延長する
  const nearExpiry = new Date(Date.now() + 88 * 24 * 60 * 60 * 1000).toISOString();
  for (const session of db.sessions.values()) session.expiresAt = nearExpiry;
  const renewed = await getUserBySession(db, token);
  assert.equal(renewed.renewed, true);
  assert.equal(db.sessionUpdates, 1);
  const extended = new Date([...db.sessions.values()][0].expiresAt).getTime() - Date.now();
  assert.ok(extended > SESSION_MS - 60 * 1000);

  // 延長した直後は再び書き込まない
  const afterRenew = await getUserBySession(db, token);
  assert.equal(afterRenew.renewed, false);
  assert.equal(db.sessionUpdates, 1);

  // 期限切れのセッションは使えない
  for (const session of db.sessions.values()) session.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal(await getUserBySession(db, token), null);
  assert.equal(await verifyLogin(db, 'hanako_1', 'correct horse').then((u) => u.id), 1);
  // 新規登録の上限（200文字）を超えるパスワードは照合しない
  assert.equal(await verifyLogin(db, 'hanako_1', 'x'.repeat(201)), null);
  assert.equal(await verifyLogin(db, 'hanako_1', ''), null);
});

test('worker: ログインの総当たりを 10 回 / 15 分で制限する', async () => {
  const db = makeFakeD1([await makeUser(1, 'hanako@example.com', 'correct horse')]);
  for (let i = 0; i < 10; i += 1) {
    const res = await worker.fetch(
      postForm('/login', { username: 'hanako@example.com', password: 'wrong' }),
      { DB: db },
    );
    // パスワードが違うので 400（ログイン画面）が返る
    assert.equal(res.status, 400, `attempt ${i}`);
  }
  const blocked = await worker.fetch(
    postForm('/login', { username: 'hanako@example.com', password: 'correct horse' }),
    { DB: db },
  );
  assert.equal(blocked.status, 400);
  const html = await blocked.text();
  assert.match(html, /短い間に何度もログインを試せません/);
});

test('worker: クロスサイトからのログアウト POST は拒否する', async () => {
  const res = await worker.fetch(
    new Request('https://kondatecho.example/logout', {
      method: 'POST',
      headers: { cookie: 'kondatecho_session=token', 'sec-fetch-site': 'cross-site' },
    }),
    { DB: makeFakeD1() },
  );
  assert.equal(res.status, 403);
});

test('worker: Origin が "null" の状態変更リクエストは拒否する', async () => {
  const db = makeFakeD1();
  const res = await worker.fetch(
    new Request('https://kondatecho.example/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'origin': 'null', 'sec-fetch-site': 'same-origin' },
      body: new URLSearchParams({ username: 'a@example.com', password: 'correct horse' }).toString(),
    }),
    { DB: db },
  );
  assert.equal(res.status, 403);
  assert.equal(db.users.length, 0);
});
