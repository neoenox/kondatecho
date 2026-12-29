import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createApiHandler, HttpError } from './lib/api.js';
import { isTransientDbError } from './lib/d1-retry.js';
import {
  createFeedback,
  createMenu,
  deleteMenu,
  getFormPrefs,
  getMenu,
  listCalendarDays,
  listFeedback,
  listMenus,
  openDb,
  reorderMenus,
  saveFormPrefs,
  setItemChecked,
  updateMenuDay,
} from './lib/db.js';
import {
  buildFeedbackValues,
  createFeedbackLimiter,
  pageParamFromUrl,
  renderAdminFeedbackPage,
  renderFeedbackPage,
  submitFeedbackForm,
} from './lib/feedback.js';
import { PlanParseError } from './lib/parser.js';
import { PAGE_STYLE } from './worker.js';

const DEFAULT_DB = fileURLToPath(new URL('./data/app.db', import.meta.url));

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/day-fix-state.js': { file: 'day-fix-state.js', type: 'text/javascript; charset=utf-8' },
  '/cooking-terms.js': { file: 'cooking-terms.js', type: 'text/javascript; charset=utf-8' },
  '/calendar.js': { file: 'calendar.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_FORM_BYTES = 64 * 1024;
const ALLOWED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);
// ローカル版は単一ユーザーなので、要望の連投制限は1つのキーで数える
export const localFeedbackLimiter = createFeedbackLimiter({ max: 5, windowMs: 10 * 60 * 1000 });

function hostnameOf(host) {
  const value = String(host ?? '').trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? null : value.slice(1, end);
  }
  return value.split(':')[0] || null;
}

/** ループバック宛のリクエストだけを受け付ける（DNS rebinding 対策） */
function verifyRequestBoundary(req) {
  if (!ALLOWED_HOSTNAMES.has(hostnameOf(req.headers.host))) {
    throw new HttpError(403, '許可されていないHostです。');
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    // "null" は sandboxed iframe / file:// などで付く。CSRF の経路になるため拒否する
    if (String(origin).trim() === 'null') throw new HttpError(403, '許可されていないOriginです。');
    let allowed = false;
    try {
      const url = new URL(String(origin));
      allowed = url.protocol === 'http:' && ALLOWED_HOSTNAMES.has(hostnameOf(url.host));
    } catch {
      allowed = false;
    }
    if (!allowed) throw new HttpError(403, '許可されていないOriginです。');
  }
}

/** 状態変更APIへのクロスサイトからのリクエストを拒否する（通常のページ遷移は許可） */
function verifyStateChangeFetch(req) {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, 'クロスサイトからのリクエストは許可されていません。');
  }
}

async function readForm(req) {
  const rawLength = req.headers['content-length'];
  if (rawLength !== undefined && Number(rawLength) > MAX_FORM_BYTES) {
    throw new HttpError(413, 'リクエストが大きすぎます。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) throw new HttpError(413, 'リクエストが大きすぎます。');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function sendHtml(res, status, html) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJson(req) {
  const contentType = String(req.headers['content-type'] || '');
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw new HttpError(415, 'Content-Typeはapplication/jsonを指定してください。');
  }
  const rawLength = req.headers['content-length'];
  if (rawLength !== undefined) {
    if (!/^\d+$/.test(String(rawLength))) {
      throw new HttpError(400, 'Content-Lengthが不正です。');
    }
    const length = Number(rawLength);
    if (!Number.isSafeInteger(length) || length > MAX_BODY_BYTES) {
      throw new HttpError(413, 'リクエストが大きすぎます。');
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'リクエストが大きすぎます。');
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'リクエストをJSONとして読み取れませんでした。');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'JSONオブジェクトを指定してください。');
  }
  return value;
}

/** .env を簡易読み込み（既に設定済みの環境変数は上書きしない） */
function loadEnvFile(file = '.env') {
  if (!existsSync(file)) return;
  try {
    const text = readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m) continue;
      let value = m[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[m[1]] == null) process.env[m[1]] = value;
    }
  } catch {
    // .env が読めなくても起動は続ける
  }
}

/**
 * HTTPサーバーを作る（listen はしない）。テストからは dbPath:':memory:' と fetchImpl を渡せる。
 */
export function createApp({
  dbPath = process.env.APP_DB || DEFAULT_DB,
  apiKey = process.env.OPENAI_API_KEY || '',
  model = process.env.OPENAI_MODEL || 'gpt-4o-mini',
  fetchImpl = globalThis.fetch,
} = {}) {
  const sqlite = openDb(dbPath);
  // ローカル版は単一ユーザー扱い（userId は null）。Workers 版ではログインしたユーザーを渡す。
  const db = {
    listMenus: (userId) => listMenus(sqlite, userId ?? null),
    listCalendarDays: (userId) => listCalendarDays(sqlite, userId ?? null),
    getMenu: (id, userId) => getMenu(sqlite, id, userId ?? null),
    createMenu: (plan, source, userId) => createMenu(sqlite, plan, source, userId ?? null),
    updateMenuDay: (menuId, day, userId) => updateMenuDay(sqlite, menuId, day, userId ?? null),
    deleteMenu: (id, userId) => deleteMenu(sqlite, id, userId ?? null),
    reorderMenus: (ids, userId) => reorderMenus(sqlite, ids, userId ?? null),
    setItemChecked: (menuId, itemId, checked, userId) => setItemChecked(sqlite, menuId, itemId, checked, userId ?? null),
    getFormPrefs: (userId) => getFormPrefs(sqlite, userId ?? null),
    saveFormPrefs: (prefs, userId) => saveFormPrefs(sqlite, prefs, userId ?? null),
  };
  const handleApi = createApiHandler({ db, apiKey, model, fetchImpl, admin: true });

  async function handle(req, res) {
    verifyRequestBoundary(req);
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;

    // ローカル版にアカウントはないが、ログアウト操作（CSRF 対策のため POST のみ）を受け付ける
    if (path === '/logout') {
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }
      verifyStateChangeFetch(req);
      res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (path === '/feedback') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const page = pageParamFromUrl(url);
        sendHtml(res, 200, renderFeedbackPage({ style: PAGE_STYLE, page }));
        return;
      }
      if (req.method === 'POST') {
        verifyStateChangeFetch(req);
        const form = await readForm(req);
        const values = buildFeedbackValues(form, url, req.headers.referer);
        const result = await submitFeedbackForm({
          values,
          userId: null,
          limiter: localFeedbackLimiter,
          saveFeedback: async (feedback) => {
            createFeedback(sqlite, feedback, null);
          },
          style: PAGE_STYLE,
          getVisitorId: () => null,
          getClientIp: () => req.socket.remoteAddress || null,
          newVisitorCookie: () => null,
        });
        sendHtml(res, result.status, result.html);
        return;
      }
      res.writeHead(405, { Allow: 'GET, HEAD, POST', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (path === '/admin/feedback') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }
      sendHtml(res, 200, renderAdminFeedbackPage({ style: PAGE_STYLE, entries: listFeedback(sqlite), username: '' }));
      return;
    }

    if (path.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') verifyStateChangeFetch(req);
      const result = await handleApi({ method: req.method, path, readJson: () => readJson(req), userId: null });
      if (result.status === 204) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      sendJson(res, result.status, result.body);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    const entry = STATIC_FILES[path];
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const body = await readFile(new URL(`./public/${entry.file}`, import.meta.url));
    res.writeHead(200, {
      'Content-Type': entry.type,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const known = err instanceof HttpError || err instanceof PlanParseError;
      const transient = !known && isTransientDbError(err);
      const status = err instanceof HttpError ? err.status : err instanceof PlanParseError ? 400 : transient ? 503 : 500;
      if (!known) {
        let path = '';
        try {
          path = new URL(req.url || '/', 'http://localhost').pathname;
        } catch {
          path = '';
        }
        console.error(
          '[server] request failed',
          JSON.stringify({
            method: req.method,
            path,
            error: err?.name || 'Error',
            message: String(err?.message ?? err).slice(0, 300),
          }),
        );
      }
      if (res.headersSent) {
        res.end();
        return;
      }
      const message = known
        ? err.message
        : transient
          ? '一時的にデータベースに接続できませんでした。少し待ってから、もう一度お試しください。'
          : 'サーバーでエラーが発生しました。少し待ってから、もう一度お試しください。';
      sendJson(res, status, { error: message });
    });
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.timeout = 0;
  server.keepAliveTimeout = 5_000;

  server.on('close', () => {
    try {
      sqlite.close();
    } catch {
      // すでに閉じている場合は無視
    }
  });

  return server;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  loadEnvFile();
  const port = Number(process.env.PORT) || 3000;
  const server = createApp();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`ポート ${port} は使用中です。PORT=3001 npm start のように別のポートを指定してください。`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`こんだて帖: http://localhost:${port}`);
    console.log('終了するには Ctrl+C を押してください。');
  });
}
