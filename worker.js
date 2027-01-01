// Cloudflare Workers 版のエントリーポイント（無料枠で動く構成: Workers + D1 + Assets + Secrets）
// アカウント（サインアップ / ログイン / ログアウト）は D1 に保存し、献立はユーザーごとに分離する。

import { createAccount, createSession, deleteSession, getUserBySession, SESSION_DAYS, verifyLogin } from './lib/accounts.js';
import { createApiHandler, HttpError } from './lib/api.js';
import { randomHex } from './lib/auth.js';
import { isTransientDbError, withD1Retry } from './lib/d1-retry.js';
import { createFeedback, listFeedback, openD1, getFeedback, setFeedbackIssue } from './lib/db-d1.js';
import {
  createFeedbackLimiter,
  buildFeedbackValues,
  feedbackLimitKey,
  pageParamFromUrl,
  renderAdminFeedbackPage,
  renderFeedbackPage,
  renderForbiddenPage,
  submitFeedbackForm,
} from './lib/feedback.js';
import { createFeedbackIssue, DEFAULT_GITHUB_REPO } from './lib/github.js';
import { PlanParseError } from './lib/parser.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_FORM_BYTES = 64 * 1024;
const SESSION_COOKIE = 'kondatecho_session';
const SESSION_MAX_AGE = SESSION_DAYS * 24 * 60 * 60;
// 最後にログインしたメールアドレス（秘密ではないのでログアウト後も1年間保持し、ログイン画面で自動入力する）
const LAST_USERNAME_COOKIE = 'kondatecho_last_username';
const LAST_USERNAME_MAX_AGE = 365 * 24 * 60 * 60;
const FEEDBACK_VISITOR_COOKIE = 'kondatecho_feedback_visitor';
const FEEDBACK_VISITOR_MAX_AGE = 24 * 60 * 60;

// アイソレート内で共有する同時生成カウンター（無料枠でも OpenAI の連打を抑える）
const generationCounter = { active: 0 };
// 連投制限は env.DB（D1）に紐づくカウンタで共有する（複数 Worker インスタンス間で有効）。
// DB がない場合はメモリの制限で動く。
const limitersCache = new WeakMap();

// DB がない場合（ローカルテストなど）はメモリの制限をそのまま使う
const memoryLimiters = {
  feedbackLimiter: createFeedbackLimiter({ max: 5, windowMs: 10 * 60 * 1000 }),
  loginLimiter: createFeedbackLimiter({ max: 10, windowMs: 15 * 60 * 1000 }),
  issueCreationLimiter: createFeedbackLimiter({ max: 1, windowMs: 10 * 60 * 1000 }),
};

function limitersFor(env) {
  const db = env && env.DB;
  if (!db) {
    return memoryLimiters;
  }
  let limiters = limitersCache.get(db);
  if (!limiters) {
    limiters = {
      feedbackLimiter: createFeedbackLimiter({ max: 5, windowMs: 10 * 60 * 1000, d1: db }),
      loginLimiter: createFeedbackLimiter({ max: 10, windowMs: 15 * 60 * 1000, d1: db }),
      issueCreationLimiter: createFeedbackLimiter({ max: 1, windowMs: 10 * 60 * 1000, d1: db, namespace: 'issue' }),
    };
    limitersCache.set(db, limiters);
  }
  return limiters;
}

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
  // Origin ヘッダーが付いていない（GET など）場合は許可する
  if (origin === null) return;
  // "null" は sandboxed iframe / file:// などで付く。CSRF の経路になるため拒否する
  if (origin === 'null') throw new HttpError(403, '許可されていないOriginです。');
  if (origin !== url.origin) throw new HttpError(403, '許可されていないOriginです。');
}

/** リクエストからクライアントIPを取り出す（Cloudflare の proxy ヘッダーを順に見る） */
function clientIpOf(request) {
  for (const name of ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip']) {
    const value = request.headers.get(name);
    if (!value) continue;
    const ip = value.split(',')[0].trim();
    if (ip) return ip;
  }
  return null;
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
    if (eq !== -1 && trimmed.slice(0, eq) === name) {
      const raw = trimmed.slice(eq + 1);
      try {
        return decodeURIComponent(raw);
      } catch {
        // 壊れたエンコードの Cookie でもリクエスト全体を 500 にしない
        return raw;
      }
    }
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

function feedbackVisitorCookie(id, url) {
  const secure = url.protocol === 'https:' ? ' Secure;' : '';
  return `${FEEDBACK_VISITOR_COOKIE}=${id}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=${FEEDBACK_VISITOR_MAX_AGE}`;
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function errorSummary(err) {
  return String(err?.message ?? err ?? '').slice(0, 300);
}

/** 管理者は環境変数 ADMIN_EMAIL に一致する人だけ（最初のアカウントでは自動ではならない） */
async function isAdminUser(env, user) {
  if (!user) return false;
  const configured = String(env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  if (!configured) return false;
  return configured === String(user.username ?? '').trim().toLowerCase();
}

async function handleFeedbackGet(request, url) {
  const page = pageParamFromUrl(url);
  const response = htmlResponse(renderFeedbackPage({ style: PAGE_STYLE, page }));
  if (!getCookie(request, FEEDBACK_VISITOR_COOKIE)) {
    response.headers.append('Set-Cookie', feedbackVisitorCookie(randomHex(16), url));
  }
  return response;
}

async function handleFeedbackPost(request, env, url, user, db) {
  const form = await readForm(request);
  const values = buildFeedbackValues(form, url, request.headers.get('referer'));
  const visitor = getCookie(request, FEEDBACK_VISITOR_COOKIE);
  const clientIp = clientIpOf(request);
  const limiters = limitersFor(env);
  const result = await submitFeedbackForm({
    values,
    userId: user ? user.id : null,
    limiter: limiters.feedbackLimiter,
    saveFeedback: async (feedback, userId) => {
      const saved = await createFeedback(db, feedback, userId ?? null);
      // GitHub issue 作成を試みる。トークンがない・失敗しても要望は保存済み
      // 連投で大量に作られないよう、送信者ごとの別制限でも守る
      if (env.GITHUB_TOKEN) {
        const issueKey = feedbackLimitKey({ userId: userId ?? null, visitorId: visitor, clientIp });
        if (await limiters.issueCreationLimiter.hit(issueKey)) {
          try {
            const issue = await createFeedbackIssue(saved, env.GITHUB_TOKEN, env.GITHUB_REPO || DEFAULT_GITHUB_REPO);
            try {
              await setFeedbackIssue(db, saved.id, issue.url);
            } catch (err) {
              console.error(
                '[worker] failed to save GitHub issue URL',
                JSON.stringify({ feedbackId: saved.id, message: errorSummary(err) }),
              );
            }
          } catch (err) {
            // issue 作成に失敗しても、要望は D1 に保存されている。原因はログに残す
            console.error(
              '[worker] failed to create GitHub issue',
              JSON.stringify({ feedbackId: saved.id, message: errorSummary(err) }),
            );
          }
        }
      }
      return saved;
    },
    style: PAGE_STYLE,
    getVisitorId: () => visitor,
    getClientIp: () => clientIp,
    newVisitorCookie: () => feedbackVisitorCookie(randomHex(16), url),
  });
  const response = htmlResponse(result.html, result.status);
  if (result.setVisitorCookie) response.headers.append('Set-Cookie', result.setVisitorCookie);
  return response;
}

function lastUsernameCookie(username, url) {
  const secure = url.protocol === 'https:' ? ' Secure;' : '';
  return `${LAST_USERNAME_COOKIE}=${encodeURIComponent(username)}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=${LAST_USERNAME_MAX_AGE}`;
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

export const PAGE_STYLE = `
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
        <label for="username">メールアドレス</label>
        <input id="username" name="username" type="email" value="${escapeHtml(username)}" autocomplete="${isLogin ? 'username' : 'email'}" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="next" required autofocus>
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
      <button class="submit" type="submit">${escapeHtml(submitLabel)}</button>
    </form>
    ${forgotNote ? '<p class="forgot"><strong>パスワードを忘れた場合:</strong> このアプリはメールを送れないため、パスワードの再発行はできません。アプリの管理者に相談してください。</p>' : ''}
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
    lead: 'メールアドレスとパスワードを入れてログインしてください。ログインすると、保存した献立表を開けます。',
    action: '/login',
    submitLabel: 'ログイン',
    error,
    username,
    usernameHint: '以前にユーザー名で登録した場合は、そのユーザー名でもログインできます。',
    passwordHint: '8文字以上',
    forgotNote: true,
    footer: 'アカウントをお持ちでない方は <a href="/signup">新規登録</a> ・ <a href="/feedback?page=ログイン">要望・不具合</a>',
  });
}

function signupPage({ error = '', username = '' } = {}) {
  return authPage({
    title: 'アカウントを作成',
    lead: 'メールアドレスとパスワードを決めてください。作成すると、そのままログインします。',
    action: '/signup',
    submitLabel: '登録する',
    error,
    username,
    usernameHint: 'ログインに使うメールアドレス（例: hanako@example.com）',
    passwordHint: '8文字以上で入力してください（200文字まで）',
    footer: 'すでにアカウントをお持ちの方は <a href="/login">ログイン</a> ・ <a href="/feedback?page=新規登録">要望・不具合</a>',
  });
}

const EMAIL_PATTERN = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

function normalizeIdentifier(value) {
  return String(value ?? '').trim().toLowerCase();
}

async function handleSignup(request, env, url, db) {
  const form = await readForm(request);
  const email = normalizeIdentifier(form.get('username'));
  const password = String(form.get('password') ?? '');
  if (!EMAIL_PATTERN.test(email)) {
    return signupPage({ error: 'メールアドレスの形式で入力してください（例: hanako@example.com）。', username: email });
  }
  if (password.length < 8 || password.length > 200) {
    return signupPage({ error: 'パスワードは8〜200文字で入力してください。', username: email });
  }
  // 初期管理者（ADMIN_EMAIL）が未作成のときは、そのメールアドレスでの登録だけを許可する
  const adminEmail = String(env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  if (adminEmail && db) {
    const row = await db.prepare('SELECT id FROM users WHERE username = ?').bind(adminEmail).first();
    if (!row && email !== adminEmail) {
      return signupPage({
        error: `最初のアカウントは管理者のメールアドレス（${adminEmail}）で登録してください。`,
        username: email,
      });
    }
  }
  const result = await createAccount(db, email, password);
  if (result.error) return signupPage({ error: result.error, username: email });
  const token = await createSession(db, result.user.id);
  return redirect('/', {}, [sessionCookie(token, url), lastUsernameCookie(result.user.username, url)]);
}

async function handleLogin(request, env, url, db) {
  const form = await readForm(request);
  const identifier = normalizeIdentifier(form.get('username'));
  const password = String(form.get('password') ?? '');
  const ip = clientIpOf(request);
  const limitKey = `login:${identifier || 'anon'}:${ip || 'unknown'}`;
  if (!(await limitersFor(env).loginLimiter.hit(limitKey))) {
    return loginPage({
      error: '短い間に何度もログインを試せません。少し待ってから、もう一度お試しください。',
      username: identifier,
    });
  }
  const user = await verifyLogin(db, identifier, password);
  if (!user) {
    return loginPage({
      error: 'メールアドレスまたはパスワードが違います。メールアドレスとパスワードを確認して、もう一度入力してください。',
      username: identifier,
    });
  }
  const token = await createSession(db, user.id);
  return redirect('/', {}, [sessionCookie(token, url), lastUsernameCookie(user.username, url)]);
}

async function handleLogout(request, env, url, db) {
  const token = getCookie(request, SESSION_COOKIE);
  await deleteSession(db, token);
  // 最後にログインしたメールアドレスの Cookie は、次回の入力の手間を減らすため消さない
  return redirect('/login', {}, [clearSessionCookie(url)]);
}

// ---------- メイン ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // 読み取りは多めに再試行し、書き込みは応答消失時の二重実行を避けるため従来どおり1回に留める
    const db = withD1Retry(env.DB, { retries: 2, writeRetries: 1, delayMs: 150 });

    try {
      verifyOrigin(request, url);
      const path = url.pathname;

      if (path === '/login' || path === '/signup' || path === '/logout') {
        if (path === '/logout') {
          if (request.method !== 'POST') {
            return withSecurityHeaders(new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } }));
          }
          verifyStateChangeFetch(request);
          return withSecurityHeaders(await handleLogout(request, env, url, db));
        }
        if (request.method === 'GET') {
          return withSecurityHeaders(
            path === '/login'
              ? loginPage({ username: getCookie(request, LAST_USERNAME_COOKIE) })
              : signupPage(),
          );
        }
        if (request.method === 'POST') {
          verifyStateChangeFetch(request);
          return withSecurityHeaders(
            path === '/login' ? await handleLogin(request, env, url, db) : await handleSignup(request, env, url, db),
          );
        }
        return withSecurityHeaders(
          new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } }),
        );
      }

      if (path === '/feedback') {
        const token = getCookie(request, SESSION_COOKIE);
        const feedbackUser = token && db ? await getUserBySession(db, token) : null;
        if (request.method === 'GET' || request.method === 'HEAD') {
          return withSecurityHeaders(await handleFeedbackGet(request, url));
        }
        if (request.method === 'POST') {
          verifyStateChangeFetch(request);
          return withSecurityHeaders(await handleFeedbackPost(request, env, url, feedbackUser, db));
        }
        return withSecurityHeaders(
          new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD, POST' } }),
        );
      }

      const sessionToken = getCookie(request, SESSION_COOKIE);
      const user = await getUserBySession(db, sessionToken);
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

      // 管理者用の「issue を作る」「再送」ボタン（フォームの POST を受け取る）
      const issueMatch = /^\/admin\/feedback\/(\d+)\/(issue|resend)$/.exec(path);
      if (issueMatch) {
        if (request.method !== 'POST') {
          return finish(new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } }));
        }
        verifyStateChangeFetch(request);
        if (!(await isAdminUser(env, user))) {
          return finish(htmlResponse(renderForbiddenPage({ style: PAGE_STYLE }), 403));
        }
        await readForm(request);
        const id = Number(issueMatch[1]);
        const entry = await getFeedback(db, id);
        if (!entry) {
          return finish(new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
        }
        if (issueMatch[2] === 'issue' && entry.issueUrl) {
          // すでに issue があるので何もしない
        } else if (!env.GITHUB_TOKEN) {
          console.error(
            '[worker] skipped GitHub issue creation because GITHUB_TOKEN is not set',
            JSON.stringify({ feedbackId: id }),
          );
        } else {
          try {
            const issue = await createFeedbackIssue(entry, env.GITHUB_TOKEN, env.GITHUB_REPO || DEFAULT_GITHUB_REPO);
            try {
              await setFeedbackIssue(db, id, issue.url);
            } catch (err) {
              console.error(
                '[worker] failed to save GitHub issue URL',
                JSON.stringify({ feedbackId: id, message: errorSummary(err) }),
              );
            }
          } catch (err) {
            // issue 作成に失敗しても、一覧はそのまま返す。原因はログに残す
            console.error(
              '[worker] failed to create GitHub issue',
              JSON.stringify({ feedbackId: id, message: errorSummary(err) }),
            );
          }
        }
        return finish(redirect('/admin/feedback'));
      }

      if (path === '/admin/feedback') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return finish(
            new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } }),
          );
        }
        if (!(await isAdminUser(env, user))) {
          return finish(htmlResponse(renderForbiddenPage({ style: PAGE_STYLE }), 403));
        }
        const entries = await listFeedback(db);
        return finish(htmlResponse(renderAdminFeedbackPage({ style: PAGE_STYLE, entries, username: user.username })));
      }

      if (path.startsWith('/api/')) {
        if (request.method !== 'GET' && request.method !== 'HEAD') verifyStateChangeFetch(request);
        const admin = request.method === 'GET' && path === '/api/config' ? await isAdminUser(env, user) : false;
        const api = createApiHandler({
          db: openD1(db),
          apiKey: env.OPENAI_API_KEY || '',
          model: env.OPENAI_MODEL || 'gpt-4o-mini',
          fetchImpl: fetch,
          generationCounter,
          admin,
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
      const transient = !known && isTransientDbError(err);
      const status = err instanceof HttpError ? err.status : err instanceof PlanParseError ? 400 : transient ? 503 : 500;
      if (!known) {
        // リクエスト本文・Cookie・ヘッダー・トークンなどは残さない
        console.error(
          '[worker] request failed',
          JSON.stringify({
            method: request.method,
            path: url.pathname,
            error: err?.name || 'Error',
            message: errorSummary(err),
          }),
        );
      }
      const message = known
        ? err.message
        : transient
          ? '一時的にデータベースに接続できませんでした。少し待ってから、もう一度お試しください。'
          : 'サーバーでエラーが発生しました。少し待ってから、もう一度お試しください。';
      return withSecurityHeaders(json({ error: message }, status));
    }
  },
};
