import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { aggregateShopping } from './lib/aggregate.js';
import { CATEGORIES } from './lib/meta.js';
import { createMenu, deleteMenu, getMenu, listMenus, openDb, setItemChecked } from './lib/db.js';
import { normalizePlan, parseChatGPTResponse, PlanParseError } from './lib/parser.js';
import { buildPrompt } from './lib/prompt.js';

const DEFAULT_DB = fileURLToPath(new URL('./data/app.db', import.meta.url));

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

const MAX_BODY_BYTES = 2 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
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
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch {
    throw new HttpError(400, 'リクエストをJSONとして読み取れませんでした。');
  }
}

function countShopping(plan) {
  return aggregateShopping(plan.days.flatMap((day) => day.meals)).length;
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
  const db = openDb(dbPath);

  async function generateWithOpenAI(body) {
    if (!apiKey) {
      throw new HttpError(
        400,
        'OpenAI APIで直接生成するには、環境変数 OPENAI_API_KEY を設定してサーバーを起動してください。',
      );
    }
    if (typeof fetchImpl !== 'function') {
      throw new HttpError(500, 'この環境では fetch が使えないため、OpenAI APIで生成できません。');
    }
    const prompt = buildPrompt(body);
    let response;
    try {
      response = await fetchImpl('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: 'あなたは献立プランナーです。指示されたJSONオブジェクトだけを出力し、説明文は付けないでください。' },
            { role: 'user', content: prompt },
          ],
          response_format: { type: 'json_object' },
        }),
        signal: AbortSignal.timeout(120000),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new HttpError(504, 'OpenAI APIの応答がタイムアウトしました。時間をおいて試してください。');
      }
      throw new HttpError(502, `OpenAI APIに接続できませんでした: ${err?.message || err}`);
    }

    const rawText = await response.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new HttpError(502, 'OpenAI APIから想定外の応答が返りました。');
    }
    if (!response.ok) {
      const detail = data?.error?.message || `HTTP ${response.status}`;
      throw new HttpError(502, `OpenAI APIエラー: ${String(detail).slice(0, 300)}`);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new HttpError(502, 'OpenAI APIから献立の本文が返りませんでした。');
    }
    const { plan, warnings } = parseChatGPTResponse(content);
    return { plan, warnings };
  }

  async function handleApi(req, res, path) {
    if (req.method === 'GET' && path === '/api/config') {
      return sendJson(res, 200, { aiEnabled: Boolean(apiKey), model, categories: CATEGORIES });
    }

    if (req.method === 'POST' && path === '/api/prompt') {
      const body = await readJson(req);
      return sendJson(res, 200, { prompt: buildPrompt(body) });
    }

    if (req.method === 'POST' && path === '/api/parse') {
      const body = await readJson(req);
      if (typeof body.text !== 'string' || !body.text.trim()) {
        throw new HttpError(400, 'ChatGPTの返答テキストが空です。');
      }
      const { plan, warnings } = parseChatGPTResponse(body.text, body.defaults || {});
      return sendJson(res, 200, { plan, warnings, shoppingCount: countShopping(plan) });
    }

    if (req.method === 'POST' && path === '/api/generate') {
      const body = await readJson(req);
      const { plan, warnings } = await generateWithOpenAI(body);
      return sendJson(res, 200, { plan, warnings, shoppingCount: countShopping(plan) });
    }

    if (req.method === 'GET' && path === '/api/menus') {
      return sendJson(res, 200, { menus: listMenus(db) });
    }

    if (req.method === 'POST' && path === '/api/menus') {
      const body = await readJson(req);
      const source = body.source === 'api' ? 'api' : 'chatgpt';
      const { plan } = normalizePlan(body.plan ?? body);
      const menu = createMenu(db, plan, source);
      return sendJson(res, 201, { menu });
    }

    const menuMatch = /^\/api\/menus\/(\d+)$/.exec(path);
    if (menuMatch) {
      const id = Number(menuMatch[1]);
      if (req.method === 'GET') {
        const menu = getMenu(db, id);
        if (!menu) throw new HttpError(404, '献立が見つかりませんでした。');
        return sendJson(res, 200, { menu });
      }
      if (req.method === 'DELETE') {
        if (!deleteMenu(db, id)) throw new HttpError(404, '献立が見つかりませんでした。');
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      throw new HttpError(405, 'この操作には対応していません。');
    }

    const itemMatch = /^\/api\/menus\/(\d+)\/items\/(\d+)$/.exec(path);
    if (itemMatch) {
      if (req.method !== 'PATCH') throw new HttpError(405, 'この操作には対応していません。');
      const body = await readJson(req);
      if (typeof body.checked !== 'boolean') {
        throw new HttpError(400, 'checked は true か false で指定してください。');
      }
      const item = setItemChecked(db, Number(itemMatch[1]), Number(itemMatch[2]), body.checked);
      if (!item) throw new HttpError(404, '買い物リストの項目が見つかりませんでした。');
      return sendJson(res, 200, { item });
    }

    throw new HttpError(404, 'APIが見つかりませんでした。');
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;

    if (path.startsWith('/api/')) {
      await handleApi(req, res, path);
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
      const status = err instanceof HttpError ? err.status : err instanceof PlanParseError ? 400 : 500;
      if (!known) console.error(err);
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, status, { error: known ? err.message : 'サーバーでエラーが発生しました。' });
    });
  });

  server.on('close', () => {
    try {
      db.close();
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
