// Cloudflare Workers 版のエントリーポイント（無料枠で動く構成: Workers + D1 + Assets + Secrets）
// アカウント（サインアップ / ログイン / ログアウト）は D1 に保存し、献立はユーザーごとに分離する。

import { createAccount, createSession, deleteSession, getUserBySession, SESSION_DAYS, verifyLogin } from './lib/accounts.js';
import { createApiHandler, HttpError } from './lib/api.js';
import { openD1 } from './lib/db-d1.js';
import { PlanParseError } from './lib/parser.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_FORM_BYTES = 64 * 1024;
const SESSION_COOKIE = 'kondatecho_session';
const SESSION_MAX_AGE = SESSION_DAYS * 24 * 60 * 60;
// 最後にログインしたユーザー名（秘密ではないのでログアウト後も1年間保持し、ログイン画面で自動入力する）
const LAST_USERNAME_COOKIE = 'kondatecho_last_username';
const LAST_USERNAME_MAX_AGE = 365 * 24 * 60 * 60;

// アイソレート内で共有する同時生成カウンター（無料枠でも OpenAI の連打を抑える）
const generationCounter = { active: 0 };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function redirect(location, extraHeaders = {}, cookies = []) {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

async function readBody(request, limit = MAX_BODY_BYTES) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new HttpError(413, 'リクエストが大きすぎます。');
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readJson(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw new HttpError(415, 'Content-Typeはapplication/jsonを指定してください。');
  }
  const rawLength = request.headers.get('content-length');
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength)) throw new HttpError(400, 'Content-Lengthが不正です。');
    const length = Number(rawLength);
    if (!Number.isSafeInteger(length) || length > MAX_BODY_BYTES) {
      throw new HttpError(413, 'リクエストが大きすぎます。');
    }
  }
  const bytes = await readBody(request);
  if (bytes.byteLength === 0) return {};
  let value;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError(400, 'リクエストをJSONとして読み取れませんでした。');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'JSONオブジェクトを指定してください。');
  }
  return value;
}

async function readForm(request) {
  const rawLength = request.headers.get('content-length');
  if (rawLength !== null && Number(rawLength) > MAX_FORM_BYTES) {
    throw new HttpError(413, 'リクエストが大きすぎます。');
  }
  const bytes = await readBody(request, MAX_FORM_BYTES);
  return new URLSearchParams(new TextDecoder().decode(bytes));
}

function verifyOrigin(request, url) {
  const origin = request.headers.get('origin');
  // "null" は Referrer-Policy: no-referrer のページからのフォーム送信などで付く
  // （その場合も Sec-Fetch-Site / SameSite Cookie で守る）
  if (origin === null || origin === 'null') return;
  if (origin !== url.origin) throw new HttpError(403, '許可されていないOriginです。');
}

function verifyStateChangeFetch(request) {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, 'クロスサイトからのリクエストは許可されていません。');
  }
}

// ---------- セッション Cookie ----------

function getCookie(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq !== -1 && trimmed.slice(0, eq) === name) return decodeURIComponent(trimmed.slice(eq + 1));
  }
  return '';
}

function sessionCookie(token, url) {
  const secure = url.protocol === 'https:' ? ' Secure;' : '';
  return `${SESSION_COOKIE}=${token}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE}`;
}

function clearSessionCookie(url) {
  const secure = url.protocol === 'https:' ? ' Secure;' : '';
  return `${SESSION_COOKIE}=; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=0`;
}

function lastUsernameCookie(username, url) {
  const secure = url.protocol === 'https:' ? ' Secure;' : '';
  return `${LAST_USERNAME_COOKIE}=${encodeURIComponent(username)};${secure} SameSite=Lax; Path=/; Max-Age=${LAST_USERNAME_MAX_AGE}`;
}

// ---------- ログイン・新規登録の画面 ----------

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const PAGE_STYLE = `
  *, *::before, *::after { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0; min-height: 100vh; padding: 24px 16px;
    display: flex; align-items: center; justify-content: center;
    background-color: #f4efe4;
    background-image:
      radial-gradient(1200px 500px at 10% -10%, rgba(255, 252, 242, 0.9), transparent 60%),
      radial-gradient(900px 420px at 100% 0%, rgba(230, 239, 231, 0.55), transparent 55%);
    background-attachment: fixed;
    color: #26302a;
    font-family: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Yu Gothic UI", "Yu Gothic", "Meiryo", system-ui, sans-serif;
    font-size: 16px; line-height: 1.75; -webkit-font-smoothing: antialiased;
  }
  .auth { width: min(100%, 420px); }
  .brand { display: flex; align-items: center; justify-content: center; gap: 11px; margin-bottom: 18px; text-decoration: none; color: inherit; }
  .seal {
    flex: none; width: 42px; height: 42px; border-radius: 10px; background: #2f5d46; color: #fff8ec;
    font-family: "Hiragino Mincho ProN", "Yu Mincho", "YuMincho", "Noto Serif JP", Georgia, serif;
    font-size: 1.35rem; font-weight: 600; display: inline-flex; align-items: center; justify-content: center;
    box-shadow: inset 0 0 0 2px rgba(255, 248, 236, 0.18), 0 4px 10px -4px rgba(47, 93, 70, 0.55);
  }
  .brand-text { display: flex; flex-direction: column; line-height: 1.3; }
  .brand-name { font-family: "Hiragino Mincho ProN", "Yu Mincho", "YuMincho", "Noto Serif JP", Georgia, serif; font-size: 1.25rem; font-weight: 600; letter-spacing: 0.1em; }
  .brand-sub { font-size: 0.66rem; color: #6d7268; letter-spacing: 0.12em; }
  .card {
    background: #fffdf8; border: 1px solid #e2d9c7; border-radius: 14px;
    box-shadow: 0 1px 2px rgba(46, 38, 20, 0.05), 0 8px 24px -12px rgba(46, 38, 20, 0.18);
    padding: 26px 24px 22px;
  }
  .kicker { margin: 0 0 6px; font-size: 0.68rem; font-weight: 700; letter-spacing: 0.26em; color: #b6532f; }
  h1 { margin: 0; font-family: "Hiragino Mincho ProN", "Yu Mincho", "YuMincho", "Noto Serif JP", Georgia, serif; font-size: 1.55rem; font-weight: 600; line-height: 1.4; letter-spacing: 0.04em; }
  .lead { margin: 8px 0 18px; color: #6d7268; font-size: 0.9rem; line-height: 1.75; }
  .error {
    display: flex; align-items: flex-start; gap: 9px; margin: 0 0 16px; padding: 12px 14px;
    border: 1px solid #e6bca8; border-radius: 10px; background: #f8e7dd; color: #94391c;
    font-size: 0.9rem; font-weight: 600; line-height: 1.65;
  }
  .error-mark {
    flex: none; width: 20px; height: 20px; margin-top: 2px; border-radius: 50%;
    background: #b6532f; color: #fff8ec; font-size: 0.78rem; font-weight: 700; line-height: 1;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .field { margin-bottom: 16px; }
  .field label { display: block; margin-bottom: 6px; font-size: 0.78rem; font-weight: 700; letter-spacing: 0.06em; color: #5b6157; }
  .field input {
    display: block; width: 100%; min-height: 50px; padding: 12px 14px;
    border: 1px solid #cfc4ae; border-radius: 10px; background: #fffefb; color: #26302a;
    font: inherit; font-size: 1rem; line-height: 1.5;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .field input:focus { outline: none; border-color: #2f5d46; box-shadow: 0 0 0 3px rgba(47, 93, 70, 0.16); }
  .field-hint { margin: 6px 0 0; font-size: 0.76rem; line-height: 1.6; color: #6d7268; }
  .pw-wrap { position: relative; }
  .pw-wrap input { padding-right: 6.4rem; }
  .pw-toggle {
    position: absolute; top: 50%; right: 6px; transform: translateY(-50%);
    min-height: 40px; padding: 0 12px; border: 1px solid #cfc4ae; border-radius: 8px;
    background: #fffdf8; color: #2f5d46; font: inherit; font-size: 0.84rem; font-weight: 700;
    cursor: pointer; transition: background-color 0.15s ease, border-color 0.15s ease;
  }
  .pw-toggle:hover { background: #e6efe7; border-color: #2f5d46; }
  .submit {
    display: flex; align-items: center; justify-content: center; width: 100%; min-height: 52px;
    margin-top: 6px; padding: 12px 20px; border: none; border-radius: 999px;
    background: #2f5d46; color: #fff8ec; font: inherit; font-size: 1rem; font-weight: 700; letter-spacing: 0.04em;
    cursor: pointer; box-shadow: 0 6px 16px -8px rgba(47, 93, 70, 0.65);
    transition: background-color 0.15s ease, transform 0.15s ease;
  }
  .submit:hover { background: #244836; }
  .submit:active { transform: translateY(1px); }
  .forgot {
    margin: 16px 0 0; padding: 10px 12px; border: 1px dashed #cfc4ae; border-radius: 10px;
    font-size: 0.78rem; line-height: 1.7; color: #6d7268; background: #faf6ec;
  }
  .forgot strong { color: #5b6157; }
  .footer { margin: 16px 0 0; padding-top: 14px; border-top: 1px solid #e2d9c7; text-align: center; font-size: 0.86rem; color: #6d7268; }
  .footer a { color: #2f5d46; font-weight: 700; text-decoration: underline; text-underline-offset: 2px; }
  .footer a:hover { color: #244836; }
  :focus-visible { outline: 2px solid #2f5d46; outline-offset: 2px; }
  @media (max-width: 420px) {
    body { padding: 16px 12px; }
    .card { padding: 22px 16px 18px; }
    h1 { font-size: 1.4rem; }
  }
`;

function authPage({
  title,
  lead,
  action,
  submitLabel,
  error = '',
  username = '',
  footer = '',
  codeField = false,
  usernameHint = '',
  passwordHint = '8文字以上',
  forgotNote = false,
}) {
  const isLogin = action === '/login';
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f4efe4">
<title>${escapeHtml(title)} - こんだて帖</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main class="auth">
  <a class="brand" href="/" aria-label="こんだて帖">
    <span class="seal" aria-hidden="true">献</span>
    <span class="brand-text">
      <span class="brand-name">こんだて帖</span>
      <span class="brand-sub">ChatGPTの献立表</span>
    </span>
  </a>
  <section class="card">
    <p class="kicker">${isLogin ? 'LOGIN' : 'SIGN UP'}</p>
    <h1>${escapeHtml(title)}</h1>
    <p class="lead">${escapeHtml(lead)}</p>
    ${error ? `<div class="error" role="alert"><span class="error-mark" aria-hidden="true">!</span><span>${escapeHtml(error)}</span></div>` : ''}
    <form method="post" action="${escapeHtml(action)}" autocomplete="on">
      <div class="field">
        <label for="username">ユーザー名</label>
        <input id="username" name="username" type="text" value="${escapeHtml(username)}" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="next" required autofocus>
        ${usernameHint ? `<p class="field-hint">${escapeHtml(usernameHint)}</p>` : ''}
      </div>
      <div class="field">
        <label for="password">パスワード</label>
        <div class="pw-wrap">
          <input id="password" name="password" type="password" autocomplete="${isLogin ? 'current-password' : 'new-password'}" minlength="8" maxlength="200" enterkeyhint="done" aria-describedby="password-hint" required>
          <button type="button" id="toggle-password" class="pw-toggle" aria-controls="password" aria-pressed="false" aria-label="パスワードを表示する">表示する</button>
        </div>
        <p class="field-hint" id="password-hint">${escapeHtml(passwordHint)}</p>
      </div>
      ${codeField ? '<div class="field"><label for="code">招待コード</label><input id="code" name="code" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="done" required></div>' : ''}
      <button class="submit" type="submit">${escapeHtml(submitLabel)}</button>
    </form>
    ${forgotNote ? '<p class="forgot"><strong>パスワードを忘れた場合:</strong> このアプリはメールアドレスを使っていないため、パスワードの再発行はできません。新しいアカウントを作るか、アプリの管理者に相談してください。</p>' : ''}
    <p class="footer">${footer}</p>
  </section>
</main>
<script>
(function () {
  var pw = document.getElementById('password');
  var toggle = document.getElementById('toggle-password');
  if (pw && toggle) {
    toggle.addEventListener('click', function () {
      var show = pw.type === 'password';
      pw.type = show ? 'text' : 'password';
      toggle.textContent = show ? '隠す' : '表示する';
      toggle.setAttribute('aria-pressed', show ? 'true' : 'false');
      toggle.setAttribute('aria-label', show ? 'パスワードを隠す' : 'パスワードを表示する');
      pw.focus();
    });
  }
})();
</script>
</body>
</html>`;
  return new Response(html, {
    status: error ? 400 : 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function loginPage({ error = '', username = '' } = {}) {
  return authPage({
    title: 'こんだて帖にログイン',
    lead: 'ユーザー名とパスワードを入れてログインしてください。ログインすると、保存した献立表を開けます。',
    action: '/login',
    submitLabel: 'ログイン',
    error,
    username,
    passwordHint: '8文字以上',
    forgotNote: true,
    footer: 'アカウントをお持ちでない方は <a href="/signup">新規登録</a>',
  });
}

function signupPage({ error = '', username = '', codeField = false } = {}) {
  return authPage({
    title: 'アカウントを作成',
    lead: 'ユーザー名とパスワードを決めてください。作成すると、そのままログインします。',
    action: '/signup',
    submitLabel: '登録する',
    error,
    username,
    codeField,
    usernameHint: '3〜32文字の英数字・_・-（例: hanako_1）',
    passwordHint: '8文字以上で入力してください（200文字まで）',
    footer: 'すでにアカウントをお持ちの方は <a href="/login">ログイン</a>',
  });
}

async function handleSignup(request, env, url) {
  const form = await readForm(request);
  const username = String(form.get('username') ?? '').trim();
  const password = String(form.get('password') ?? '');
  const codeField = Boolean(env.SIGNUP_CODE);
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(username)) {
    return signupPage({ error: 'ユーザー名は3〜32文字の英数字・_・-で入力してください。', username, codeField });
  }
  if (password.length < 8 || password.length > 200) {
    return signupPage({ error: 'パスワードは8〜200文字で入力してください。', username, codeField });
  }
  if (codeField && String(form.get('code') ?? '') !== env.SIGNUP_CODE) {
    return signupPage({ error: '招待コードが違います。', username, codeField });
  }
  const result = await createAccount(env.DB, username, password);
  if (result.error) return signupPage({ error: result.error, username, codeField });
  const token = await createSession(env.DB, result.user.id);
  return redirect('/', {}, [sessionCookie(token, url), lastUsernameCookie(result.user.username, url)]);
}

async function handleLogin(request, env, url) {
  const form = await readForm(request);
  const username = String(form.get('username') ?? '').trim();
  const password = String(form.get('password') ?? '');
  const user = await verifyLogin(env.DB, username, password);
  if (!user) {
    return loginPage({
      error: 'ユーザー名またはパスワードが違います。ユーザー名とパスワードを確認して、もう一度入力してください。',
      username,
    });
  }
  const token = await createSession(env.DB, user.id);
  return redirect('/', {}, [sessionCookie(token, url), lastUsernameCookie(user.username, url)]);
}

async function handleLogout(request, env, url) {
  const token = getCookie(request, SESSION_COOKIE);
  await deleteSession(env.DB, token);
  // 最後にログインしたユーザー名の Cookie は、次回の入力の手間を減らすため消さない
  return redirect('/login', {}, [clearSessionCookie(url)]);
}

// ---------- メイン ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      verifyOrigin(request, url);
      const path = url.pathname;

      if (path === '/login' || path === '/signup' || path === '/logout') {
        if (path === '/logout') {
          if (request.method !== 'GET' && request.method !== 'POST') {
            return withSecurityHeaders(new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, POST' } }));
          }
          return withSecurityHeaders(await handleLogout(request, env, url));
        }
        if (request.method === 'GET') {
          return withSecurityHeaders(
            path === '/login'
              ? loginPage({ username: getCookie(request, LAST_USERNAME_COOKIE) })
              : signupPage({ codeField: Boolean(env.SIGNUP_CODE) }),
          );
        }
        if (request.method === 'POST') {
          verifyStateChangeFetch(request);
          return withSecurityHeaders(
            path === '/login' ? await handleLogin(request, env, url) : await handleSignup(request, env, url),
          );
        }
        return withSecurityHeaders(
          new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, POST' } }),
        );
      }

      const sessionToken = getCookie(request, SESSION_COOKIE);
      const user = await getUserBySession(env.DB, sessionToken);
      if (!user) {
        if (path.startsWith('/api/')) return json({ error: 'ログインが必要です。' }, 401);
        return redirect('/login');
      }
      // セッション期限を延長したときは Cookie の期限も更新する
      const renewCookie = user.renewed ? sessionCookie(sessionToken, url) : '';
      const finish = (response) => {
        if (renewCookie) response.headers.append('Set-Cookie', renewCookie);
        return withSecurityHeaders(response);
      };

      if (path.startsWith('/api/')) {
        if (request.method !== 'GET' && request.method !== 'HEAD') verifyStateChangeFetch(request);
        const api = createApiHandler({
          db: openD1(env.DB),
          apiKey: env.OPENAI_API_KEY || '',
          model: env.OPENAI_MODEL || 'gpt-4o-mini',
          fetchImpl: fetch,
          generationCounter,
        });
        const result = await api({
          method: request.method,
          path,
          readJson: () => readJson(request),
          userId: user.id,
        });
        if (result.status === 204) {
          return finish(new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }));
        }
        return finish(json(result.body, result.status));
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return finish(
          new Response('Method Not Allowed', {
            status: 405,
            headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' },
          }),
        );
      }
      return finish(await env.ASSETS.fetch(request));
    } catch (err) {
      const known = err instanceof HttpError || err instanceof PlanParseError;
      const status = err instanceof HttpError ? err.status : err instanceof PlanParseError ? 400 : 500;
      if (!known) console.error(err);
      return json({ error: known ? err.message : 'サーバーでエラーが発生しました。' }, status);
    }
  },
};
