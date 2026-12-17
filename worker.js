// Cloudflare Workers 版のエントリーポイント（無料枠で動く構成: Workers + D1 + Assets + Secrets）
// アカウント（サインアップ / ログイン / ログアウト）は D1 に保存し、献立はユーザーごとに分離する。

import { createAccount, createSession, deleteSession, getUserBySession, verifyLogin } from './lib/accounts.js';
import { createApiHandler, HttpError } from './lib/api.js';
import { openD1 } from './lib/db-d1.js';
import { PlanParseError } from './lib/parser.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_FORM_BYTES = 64 * 1024;
const SESSION_COOKIE = 'kondatecho_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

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

function redirect(location, extraHeaders = {}) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store', ...extraHeaders },
  });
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
  body { font-family: system-ui, sans-serif; background: #faf7f2; color: #333; display: grid; place-items: center; min-height: 100vh; margin: 0; }
  main { background: #fff; padding: 2rem; border-radius: 12px; box-shadow: 0 4px 24px rgba(0,0,0,.08); width: min(90vw, 340px); }
  h1 { font-size: 1.3rem; margin: 0 0 .25rem; }
  p.lead { margin: 0 0 1.25rem; color: #777; font-size: .85rem; }
  label { display: block; font-size: .8rem; font-weight: 600; margin-bottom: .3rem; }
  input { width: 100%; box-sizing: border-box; padding: .6rem; border: 1px solid #ccc; border-radius: 8px; margin-bottom: .9rem; font-size: 1rem; }
  button { width: 100%; padding: .65rem; border: 0; border-radius: 8px; background: #2f5d46; color: #fff; font-weight: 600; font-size: 1rem; cursor: pointer; }
  .error { background: #fdecea; color: #a12622; padding: .6rem .8rem; border-radius: 8px; font-size: .85rem; margin-bottom: 1rem; }
  .footer { margin-top: 1rem; font-size: .85rem; text-align: center; color: #777; }
  .footer a { color: #2f5d46; }
`;

function authPage({ title, lead, action, submitLabel, error = '', username = '', footer = '', codeField = false }) {
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - こんだて帖</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p class="lead">${escapeHtml(lead)}</p>
  ${error ? `<div class="error" role="alert">${escapeHtml(error)}</div>` : ''}
  <form method="post" action="${escapeHtml(action)}">
    <label for="username">ユーザー名</label>
    <input id="username" name="username" value="${escapeHtml(username)}" autocomplete="username" required>
    <label for="password">パスワード</label>
    <input id="password" name="password" type="password" autocomplete="${action === '/login' ? 'current-password' : 'new-password'}" minlength="8" required>
    ${codeField ? '<label for="code">招待コード</label><input id="code" name="code" required>' : ''}
    <button type="submit">${escapeHtml(submitLabel)}</button>
  </form>
  <p class="footer">${footer}</p>
</main>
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
    lead: 'アカウントでログインすると、献立表を開けます。',
    action: '/login',
    submitLabel: 'ログイン',
    error,
    username,
    footer: 'アカウントをお持ちでない方は <a href="/signup">新規登録</a>',
  });
}

function signupPage({ error = '', username = '', codeField = false } = {}) {
  return authPage({
    title: 'アカウントを作成',
    lead: 'ユーザー名とパスワードを決めてください（パスワードは8文字以上）。',
    action: '/signup',
    submitLabel: '登録する',
    error,
    username,
    codeField,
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
  return redirect('/', { 'Set-Cookie': sessionCookie(token, url) });
}

async function handleLogin(request, env, url) {
  const form = await readForm(request);
  const username = String(form.get('username') ?? '').trim();
  const password = String(form.get('password') ?? '');
  const user = await verifyLogin(env.DB, username, password);
  if (!user) {
    return loginPage({ error: 'ユーザー名またはパスワードが違います。', username });
  }
  const token = await createSession(env.DB, user.id);
  return redirect('/', { 'Set-Cookie': sessionCookie(token, url) });
}

async function handleLogout(request, env, url) {
  const token = getCookie(request, SESSION_COOKIE);
  await deleteSession(env.DB, token);
  return redirect('/login', { 'Set-Cookie': clearSessionCookie(url) });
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
            path === '/login' ? loginPage() : signupPage({ codeField: Boolean(env.SIGNUP_CODE) }),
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

      const user = await getUserBySession(env.DB, getCookie(request, SESSION_COOKIE));
      if (!user) {
        if (path.startsWith('/api/')) return json({ error: 'ログインが必要です。' }, 401);
        return redirect('/login');
      }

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
          return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
        }
        return json(result.body, result.status);
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return withSecurityHeaders(
          new Response('Method Not Allowed', {
            status: 405,
            headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' },
          }),
        );
      }
      return withSecurityHeaders(await env.ASSETS.fetch(request));
    } catch (err) {
      const known = err instanceof HttpError || err instanceof PlanParseError;
      const status = err instanceof HttpError ? err.status : err instanceof PlanParseError ? 400 : 500;
      if (!known) console.error(err);
      return json({ error: known ? err.message : 'サーバーでエラーが発生しました。' }, status);
    }
  },
};
