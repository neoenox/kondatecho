// 要望フォームの入力チェック・連投制限・画面（Node / Workers 共通）

import { HttpError } from './api.js';

export const FEEDBACK_KINDS = [
  { value: 'request', label: '要望' },
  { value: 'bug', label: '不具合' },
  { value: 'other', label: 'その他' },
];

export const MAX_BODY_CHARS = 2000;
export const MAX_NAME_CHARS = 100;
export const MAX_CONTACT_CHARS = 200;
export const MAX_PAGE_CHARS = 300;

const KIND_LABELS = Object.fromEntries(FEEDBACK_KINDS.map((kind) => [kind.value, kind.label]));

export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** referer ヘッダーからパスだけを取り出す（送信元のページ情報として使う） */
export function referrerPath(referer) {
  if (!referer) return '';
  try {
    const ref = new URL(referer);
    return ref.pathname + ref.search + ref.hash;
  } catch {
    return '';
  }
}

/** URL の ?page= から画面に渡すページ名を取り出す */
export function pageParamFromUrl(url) {
  const value = url && url.searchParams ? url.searchParams.get('page') : null;
  return String(value ?? '').slice(0, MAX_PAGE_CHARS);
}

/** フォームとURLから、要望フォームの初期値（kind/body/name/contact/page）を作る */
export function buildFeedbackValues(form, url, referer) {
  const page = form.get('page') || (url ? url.searchParams.get('page') : '') || referrerPath(referer);
  return {
    kind: form.get('kind'),
    body: form.get('body'),
    name: form.get('name'),
    contact: form.get('contact'),
    page,
  };
}

function cleanText(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim();
}

/** 要望の入力をチェックして整える。名前・連絡先は空でもよい。 */
export function normalizeFeedbackInput(input = {}) {
  const kind = cleanText(input.kind);
  if (!KIND_LABELS[kind]) throw new HttpError(400, '種類を選んでください。');

  const body = cleanText(input.body);
  if (!body) throw new HttpError(400, '本文を入力してください。');
  if ([...body].length > MAX_BODY_CHARS) {
    throw new HttpError(400, `本文は${MAX_BODY_CHARS}文字以内で入力してください。`);
  }

  const name = cleanText(input.name);
  if ([...name].length > MAX_NAME_CHARS) {
    throw new HttpError(400, `お名前は${MAX_NAME_CHARS}文字以内で入力してください。`);
  }

  const contact = cleanText(input.contact);
  if ([...contact].length > MAX_CONTACT_CHARS) {
    throw new HttpError(400, `連絡先は${MAX_CONTACT_CHARS}文字以内で入力してください。`);
  }

  const page = cleanText(input.page).slice(0, MAX_PAGE_CHARS);
  return { kind, body, name, contact, page };
}

/**
 * 連投制限のキー。ログイン中は userId、Cookie があれば訪問者ID、
 * Cookie がなければ IP アドレスで識別する。どれもない匿名は共通キー。
 */
export function feedbackLimitKey({ userId = null, visitorId = null, clientIp = null } = {}) {
  if (userId) return `user:${userId}`;
  if (visitorId) return `visitor:${visitorId}`;
  if (clientIp) return `ip:${clientIp}`;
  return 'anon';
}

/**
 * 連投制限を作る。
 * d1 を渡すと rate_limit テーブル（D1 の連投カウンタ）で数えるため、
 * 複数 Worker インスタンス間でも同じカウンタが使われる（D1 に保存されるため）。
 * namespace を渡すと、カウンタのキーに名前空間を付けられる（別制限を同じキー空間で混同しないため）。
 * d1 がなければメモリで数える。
 * hit は Promise を返すので、呼び出し側は await する。
 */
export function createFeedbackLimiter({ max = 5, windowMs = 10 * 60 * 1000, maxKeys = 5000, now = () => Date.now(), d1 = null, namespace = null } = {}) {
  if (d1) {
    return {
      async hit(key) {
        const t = now();
        // カウンタのキーに名前空間を付ける（制限ごとにキーが重ならないように）
        const fullKey = namespace ? `${namespace}:${key}` : key;
        // 行がなければ作成（count=0, window_start=t）
        await d1
          .prepare(
            `INSERT INTO rate_limit (key, count, window_start) VALUES (?, 0, ?) ON CONFLICT(key) DO NOTHING`,
          )
          .bind(fullKey, t)
          .run();
        // 窓が切れたら count を 0 に戻してから始める
        await d1
          .prepare(
            `UPDATE rate_limit SET count = 0, window_start = ? WHERE key = ? AND ? - window_start >= ?`,
          )
          .bind(t, fullKey, t, windowMs)
          .run();
        // count を 1 増やす。count が max 未満のときだけ増やす（それ以外は増やさない）
        const info = await d1
          .prepare(`UPDATE rate_limit SET count = count + 1 WHERE key = ? AND count < ?`)
          .bind(fullKey, max)
          .run();
        return Boolean(info && info.meta && info.meta.changes > 0);
      },
      async reset() {
        await d1.prepare('DELETE FROM rate_limit').run();
      },
    };
  }
  const hits = new Map();
  // 期限切れのキーを掃除して、キーが増え続けてメモリを圧迫するのを防ぐ
  const prune = (t) => {
    for (const [key, list] of hits) {
      const active = list.filter((at) => t - at < windowMs);
      if (active.length === 0) hits.delete(key);
      else if (active.length !== list.length) hits.set(key, active);
    }
  };
  return {
    async hit(key) {
      const t = now();
      if (hits.size >= maxKeys) prune(t);
      const list = (hits.get(key) || []).filter((at) => t - at < windowMs);
      if (list.length >= max) {
        hits.set(key, list);
        return false;
      }
      // 追跡できるキー数の上限に達した新しいキーは、既存の制限を壊さないよう記録せずに通す
      if (!hits.has(key) && hits.size >= maxKeys) return true;
      list.push(t);
      hits.set(key, list);
      return true;
    },
    async reset() {
      hits.clear();
    },
  };
}

const FEEDBACK_RATE_LIMIT_MESSAGE = '短い間に何度も送信できません。少し待ってから、もう一度お試しください。';

/**
 * フォーム送信の共通処理（Node / Workers で同じ流れを使う）。
 * 入力チェック → 連投制限 → 保存 → 完了画面の順で処理する。
 * getVisitorId で現在の訪問者ID（あれば）を見て、newVisitorCookie でCookieを発行する。
 * getClientIp でクライアントIP（あれば）を見て、Cookie がない匿名の連投制限のキーにする。
 */
export async function submitFeedbackForm({
  values,
  userId,
  limiter,
  saveFeedback,
  style,
  getVisitorId,
  getClientIp,
  newVisitorCookie,
}) {
  let feedback;
  try {
    feedback = normalizeFeedbackInput(values);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return {
      status: err.status,
      html: renderFeedbackPage({ style, error: err.message, values, page: values.page }),
      setVisitorCookie: null,
    };
  }
  // 送信者を決める（ユーザー > Cookie の訪問者ID > IP > 共通フォールバック）
  // Cookie も IP もないリクエストは毎回違うキーを持たず、共通カウンターで制限する
  const visitorId = getVisitorId() || null;
  const clientIp = getClientIp ? getClientIp() : null;
  const key = feedbackLimitKey({ userId, visitorId, clientIp });
  if (!(await limiter.hit(key))) {
    return {
      status: 429,
      html: renderFeedbackPage({ style, error: FEEDBACK_RATE_LIMIT_MESSAGE, values, page: values.page }),
      setVisitorCookie: null,
    };
  }
  await saveFeedback(feedback, userId);
  let setVisitorCookie = null;
  if (!getVisitorId() && newVisitorCookie) {
    setVisitorCookie = newVisitorCookie();
  }
  return { status: 200, html: renderThanksPage({ style }), setVisitorCookie };
}

const FEEDBACK_CSS = `
  .auth.feedback { width: min(100%, 560px); }
  .auth.admin-feedback { width: min(100%, 860px); }
  .field textarea, .field select {
    display: block; width: 100%; padding: 12px 14px;
    border: 1px solid #cfc4ae; border-radius: 10px; background: #fffefb; color: #26302a;
    font: inherit; font-size: 1rem; line-height: 1.5;
  }
  .field textarea { min-height: 150px; resize: vertical; }
  .field textarea:focus, .field select:focus {
    outline: none; border-color: #2f5d46; box-shadow: 0 0 0 3px rgba(47, 93, 70, 0.16);
  }
  .thanks-card { text-align: center; }
  .feedback-item {
    margin: 0 0 14px; padding: 16px; border: 1px solid #e2d9c7; border-radius: 12px; background: #fffefb;
  }
  .feedback-item-head {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px;
    font-size: 0.8rem; color: #6d7268;
  }
  .feedback-kind {
    display: inline-block; padding: 2px 10px; border-radius: 999px;
    background: #e6efe7; color: #2f5d46; font-size: 0.78rem; font-weight: 700;
  }
  .feedback-body { margin: 0 0 10px; white-space: pre-wrap; word-break: break-word; }
  .feedback-meta { margin: 0; font-size: 0.8rem; line-height: 1.8; color: #6d7268; word-break: break-word; }
  .feedback-meta span { display: inline-block; margin-right: 14px; }
  .feedback-issue-form { margin: 10px 0 0; }
  .feedback-issue-form button {
    padding: 8px 14px; border: 1px solid #cfc4ae; border-radius: 10px;
    background: #fffefb; color: #26302a; font: inherit; cursor: pointer;
  }
`

function pageShell({ style, title, kicker, heading, body }) {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f4efe4">
<title>${escapeHtml(title)} - こんだて帖</title>
<style>${style}${FEEDBACK_CSS}</style>
</head>
<body>
<main class="auth ${kicker === 'FEEDBACK' ? 'feedback' : 'admin-feedback'}">
  <a class="brand" href="/" aria-label="こんだて帖">
    <span class="seal" aria-hidden="true">献</span>
    <span class="brand-text">
      <span class="brand-name">こんだて帖</span>
      <span class="brand-sub">ChatGPTの献立表</span>
    </span>
  </a>
  <section class="card">
    <p class="kicker">${escapeHtml(kicker)}</p>
    <h1>${escapeHtml(heading)}</h1>
    ${body}
  </section>
</main>
</body>
</html>`;
}

/** 要望フォームの画面 */
export function renderFeedbackPage({
  style,
  error = '',
  values = {},
  page = '',
  backHref = '/',
  backLabel = 'こんだて帖へもどる',
}) {
  const kind = values.kind ?? 'request';
  const options = FEEDBACK_KINDS.map(
    (item) =>
      `<option value="${item.value}"${item.value === kind ? ' selected' : ''}>${item.label}</option>`,
  ).join('');
  const body = `
    <p class="lead">気づいたことや、こうなるとうれしいことを教えてください。お名前と連絡先は空のままでも送れます（匿名）。</p>
    ${error ? `<div class="error" role="alert"><span class="error-mark" aria-hidden="true">!</span><span>${escapeHtml(error)}</span></div>` : ''}
    <form method="post" action="/feedback" id="feedbackForm">
      <div class="field">
        <label for="kind">種類</label>
        <select id="kind" name="kind" required>
          ${options}
        </select>
      </div>
      <div class="field">
        <label for="body">本文（必須）</label>
        <textarea id="body" name="body" rows="6" maxlength="${MAX_BODY_CHARS}" placeholder="例: 買い物リストの並びを変えたい / 保存ボタンが反応しない" required>${escapeHtml(values.body ?? '')}</textarea>
        <p class="field-hint">${MAX_BODY_CHARS}文字まで入力できます。</p>
      </div>
      <div class="field">
        <label for="name">お名前（任意）</label>
        <input id="name" name="name" type="text" maxlength="${MAX_NAME_CHARS}" value="${escapeHtml(values.name ?? '')}" autocomplete="name" placeholder="空のままでも送れます">
      </div>
      <div class="field">
        <label for="contact">連絡先（任意・メールなど）</label>
        <input id="contact" name="contact" type="text" maxlength="${MAX_CONTACT_CHARS}" value="${escapeHtml(values.contact ?? '')}" autocomplete="email" placeholder="例: hanako@example.com">
        <p class="field-hint">返事が必要なときだけ入れてください。空のままでも送れます。</p>
      </div>
      <input type="hidden" id="feedbackPage" name="page" value="${escapeHtml(page)}">
      <p class="field-hint">送信元のページは自動で添えて保存します。</p>
      <button class="submit" type="submit" id="feedbackSubmit">送信する</button>
    </form>
    <p class="footer"><a href="${escapeHtml(backHref)}">${escapeHtml(backLabel)}</a></p>
    <script>
    (function () {
      var form = document.getElementById('feedbackForm');
      var button = document.getElementById('feedbackSubmit');
      if (!form || !button) return;
      var sending = false;
      form.addEventListener('submit', function (event) {
        if (sending) {
          event.preventDefault();
          return;
        }
        sending = true;
        button.disabled = true;
        button.textContent = '送信中…';
      });
    })();
    </script>`;
  return pageShell({ style, title: '要望・不具合をおしらせ', kicker: 'FEEDBACK', heading: '要望・不具合をおしらせ', body });
}

/** 送信できたことを短く伝える画面 */
export function renderThanksPage({ style, backHref = '/', backLabel = 'こんだて帖へもどる' }) {
  const body = `
    <p class="lead thanks-card" role="status">ありがとう、いただきました。</p>
    <p class="footer"><a href="${escapeHtml(backHref)}">${escapeHtml(backLabel)}</a> ・ <a href="/feedback">もう1つ送る</a></p>`;
  return pageShell({ style, title: 'ありがとう、いただきました', kicker: 'THANK YOU', heading: 'ありがとう、いただきました', body });
}

function safeHttpUrl(value) {
  const url = String(value ?? '').trim();
  return /^https?:\/\//i.test(url) ? url : '';
}

function formatDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso ?? '');
  try {
    return new Intl.DateTimeFormat('ja-JP', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Tokyo',
    }).format(date);
  } catch {
    return String(iso ?? '');
  }
}

/** 管理者だけが見られる要望一覧 */
export function renderAdminFeedbackPage({ style, entries = [], username = '' }) {
  const items = entries.length === 0
    ? '<p class="lead">まだ要望はありません。</p>'
    : entries
        .map((entry) => {
          const kindLabel = KIND_LABELS[entry.kind] || 'その他';
          const meta = [];
          if (entry.name) meta.push(`<span>お名前: ${escapeHtml(entry.name)}</span>`);
          if (entry.contact) meta.push(`<span>連絡先: ${escapeHtml(entry.contact)}</span>`);
          if (entry.page) meta.push(`<span>送信元: ${escapeHtml(entry.page)}</span>`);
          meta.push(`<span>${entry.userId ? `ログイン中（ID ${escapeHtml(entry.userId)}）` : '未ログイン'}</span>`);
          meta.push(entry.issueUrl ? '<span>issue 作成済み</span>' : '<span>issue 未作成</span>');
          const metaLine = meta.join('');
          const issueUrl = safeHttpUrl(entry.issueUrl);
          const actions = entry.issueUrl
            ? `<form method="post" action="/admin/feedback/${escapeHtml(String(entry.id))}/resend" class="feedback-issue-form">
        <button type="submit">再送</button>
      </form>`
            : `<form method="post" action="/admin/feedback/${escapeHtml(String(entry.id))}/issue" class="feedback-issue-form">
        <button type="submit">issue を作る</button>
      </form>`;
          return `<article class="feedback-item">
            <div class="feedback-item-head">
              <span class="feedback-kind">${escapeHtml(kindLabel)}</span>
              <span>${escapeHtml(formatDateTime(entry.createdAt))}</span>
              <span>#${escapeHtml(entry.id)}</span>
            </div>
            <p class="feedback-body">${escapeHtml(entry.body)}</p>
            <p class="feedback-meta">${metaLine}</p>
            ${issueUrl ? `<p class="feedback-meta"><a href="${escapeHtml(issueUrl)}" target="_blank" rel="noopener noreferrer">GitHub issue を開く</a></p>` : ''}
            ${actions}
          </article>`;
        })
        .join('');
  const body = `
    <p class="lead">${username ? `${escapeHtml(username)} さん、` : ''}届いた要望・不具合の一覧です（${entries.length}件）。</p>
    ${items}
    <p class="footer"><a href="/">こんだて帖へもどる</a></p>`;
  return pageShell({ style, title: '要望一覧', kicker: 'ADMIN', heading: '要望一覧', body });
}

/** 管理者でない人に見せる画面 */
export function renderForbiddenPage({ style }) {
  const body = `
    <p class="lead">この画面は管理者だけが見られます。</p>
    <p class="footer"><a href="/">こんだて帖へもどる</a></p>`;
  return pageShell({ style, title: '見られません', kicker: 'ADMIN', heading: 'この画面は見られません', body });
}
