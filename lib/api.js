// Node サーバーと Cloudflare Workers で共有する API 処理（実行環境に依存しない）

import { aggregateShopping } from './aggregate.js';
import { CATEGORIES, normalizeDate } from './meta.js';
import { normalizePlan, parseChatGPTResponse, parseDayResponse } from './parser.js';
import { normalizeFormPrefs } from './prefs.js';
import { buildDayPrompt, buildPrompt } from './prompt.js';

const MAX_OPENAI_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CONCURRENT_GENERATIONS = 2;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function parseId(raw) {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'IDが不正です。');
  return id;
}

function countShopping(plan) {
  return aggregateShopping(plan.days.flatMap((day) => day.meals)).length;
}

/** OpenAI の応答をストリームで受け取り、サイズを上限で切る（Node / Workers 共通） */
async function readResponseBody(response) {
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_OPENAI_RESPONSE_BYTES) {
        await reader.cancel();
        throw new HttpError(502, 'OpenAI APIの応答が大きすぎます。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * API ハンドラーを作る。
 * db は { listMenus, listCalendarDays, getMenu, createMenu, updateMenuDay, deleteMenu, reorderMenus, setItemChecked, getFormPrefs, saveFormPrefs } を持つオブジェクト
 * （Node の同期 SQLite でも D1 の非同期でもよい。戻り値は await される）。
 */
export function createApiHandler({
  db,
  apiKey = '',
  model = 'gpt-4o-mini',
  fetchImpl = globalThis.fetch,
  generationCounter = { active: 0 },
  admin = false,
}) {
  async function withGenerationLimit(fn) {
    if (generationCounter.active >= MAX_CONCURRENT_GENERATIONS) {
      throw new HttpError(429, '生成処理が混雑しています。しばらくしてからお試しください。');
    }
    generationCounter.active++;
    try {
      return await fn();
    } finally {
      generationCounter.active--;
    }
  }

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
          max_tokens: 4096,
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
      // 上流の詳細はクライアントに返さず、ログにだけ残す
      console.error('OpenAI API request failed:', err?.message || err);
      throw new HttpError(502, 'OpenAI APIとの通信に失敗しました。');
    }

    let rawText;
    try {
      rawText = await readResponseBody(response);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new HttpError(504, 'OpenAI APIの応答がタイムアウトしました。時間をおいて試してください。');
      }
      // ストリーム読み取り中の切断など。上流の詳細はログにだけ残す
      console.error('OpenAI API response read failed:', err?.message || err);
      throw new HttpError(502, 'OpenAI APIとの通信に失敗しました。');
    }
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new HttpError(502, 'OpenAI APIから想定外の応答が返りました。');
    }
    if (!response.ok) {
      console.error(`OpenAI API error (HTTP ${response.status}):`, data?.error?.message || '');
      throw new HttpError(502, `OpenAI APIでエラーが発生しました（HTTP ${response.status}）。`);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new HttpError(502, 'OpenAI APIから献立の本文が返りませんでした。');
    }
    const { plan, warnings } = parseChatGPTResponse(content);
    return { plan, warnings };
  }

  /**
   * @param {{ method: string, path: string, readJson: () => Promise<object>, userId?: number|null }} request
   * @returns {Promise<{ status: number, body: unknown }>} body が null かつ status 204 なら本文なし
   */
  return async function handleApi({ method, path, readJson, userId = null }) {
    if (method === 'GET' && path === '/api/config') {
      return { status: 200, body: { aiEnabled: Boolean(apiKey), model, categories: CATEGORIES, admin: Boolean(admin) } };
    }

    if (method === 'POST' && path === '/api/prompt') {
      const body = await readJson();
      return { status: 200, body: { prompt: buildPrompt(body) } };
    }

    if (method === 'POST' && path === '/api/prompt/day') {
      const body = await readJson();
      return { status: 200, body: { prompt: buildDayPrompt(body) } };
    }

    if (method === 'POST' && path === '/api/parse/day') {
      const body = await readJson();
      if (typeof body.text !== 'string' || !body.text.trim()) {
        throw new HttpError(400, 'ChatGPTの返答テキストが空です。');
      }
      const { day, warnings } = parseDayResponse(body.text, body.defaults || body);
      return { status: 200, body: { day, warnings, shoppingCount: aggregateShopping(day.meals).length } };
    }

    if (method === 'POST' && path === '/api/parse') {
      const body = await readJson();
      if (typeof body.text !== 'string' || !body.text.trim()) {
        throw new HttpError(400, 'ChatGPTの返答テキストが空です。');
      }
      const { plan, warnings } = parseChatGPTResponse(body.text, body.defaults || {});
      return { status: 200, body: { plan, warnings, shoppingCount: countShopping(plan) } };
    }

    if (method === 'POST' && path === '/api/generate') {
      const body = await readJson();
      const { plan, warnings } = await withGenerationLimit(() => generateWithOpenAI(body));
      return { status: 200, body: { plan, warnings, shoppingCount: countShopping(plan) } };
    }

    if (method === 'GET' && path === '/api/menus') {
      return { status: 200, body: { menus: await db.listMenus(userId) } };
    }

    if (method === 'GET' && path === '/api/calendar') {
      return { status: 200, body: { days: await db.listCalendarDays(userId) } };
    }

    if (method === 'GET' && path === '/api/prefs') {
      return { status: 200, body: { prefs: await db.getFormPrefs(userId) } };
    }

    if (method === 'POST' && path === '/api/menus') {
      const body = await readJson();
      const source = body.source === 'api' ? 'api' : 'chatgpt';
      const { plan } = normalizePlan(body.plan ?? body);
      const menu = await db.createMenu(plan, source, userId);
      // 献立を保存できたら、次回の入力用に条件を覚えておく（不正な条件は保存しない）
      const prefs = normalizeFormPrefs(body.prefs);
      if (prefs) {
        try {
          await db.saveFormPrefs(prefs, userId);
        } catch (err) {
          // 献立は保存済みなので、条件の保存失敗で 500 にしない
          console.error('failed to save form prefs:', err?.message || err);
        }
      }
      return { status: 201, body: { menu } };
    }

    if (method === 'PATCH' && path === '/api/menus/order') {
      const body = await readJson();
      const ids = body.ids;
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new HttpError(400, 'ids は献立IDの配列で指定してください。');
      }
      const valid =
        ids.every((id) => Number.isSafeInteger(id) && id > 0) && new Set(ids).size === ids.length;
      if (!valid) throw new HttpError(400, 'ids は重複のない正の整数で指定してください。');
      if (!(await db.reorderMenus(ids, userId))) {
        throw new HttpError(400, '献立の並び順を保存できませんでした。一覧を読み直してください。');
      }
      return { status: 200, body: { ids } };
    }

    const menuMatch = /^\/api\/menus\/(\d+)$/.exec(path);
    if (menuMatch) {
      const id = parseId(menuMatch[1]);
      if (method === 'GET') {
        const menu = await db.getMenu(id, userId);
        if (!menu) throw new HttpError(404, '献立が見つかりませんでした。');
        return { status: 200, body: { menu } };
      }
      if (method === 'DELETE') {
        if (!(await db.deleteMenu(id, userId))) throw new HttpError(404, '献立が見つかりませんでした。');
        return { status: 204, body: null };
      }
      throw new HttpError(405, 'この操作には対応していません。');
    }

    const daysMatch = /^\/api\/menus\/(\d+)\/days$/.exec(path);
    if (daysMatch) {
      if (method !== 'PATCH') throw new HttpError(405, 'この操作には対応していません。');
      const id = parseId(daysMatch[1]);
      const body = await readJson();
      const rawDay = body.day;
      if (!rawDay || typeof rawDay !== 'object' || Array.isArray(rawDay) || !Array.isArray(rawDay.meals)) {
        throw new HttpError(400, 'day は meals の配列を持つオブジェクトで指定してください。');
      }
      const date = normalizeDate(rawDay.date);
      if (rawDay.date != null && !date) {
        throw new HttpError(400, 'day.date は YYYY-MM-DD 形式で指定してください。');
      }
      const { plan } = normalizePlan({ days: [{ ...rawDay, date }] }, date ? { startDate: date } : {});
      const day = plan.days[0];
      if (day.meals.length === 0) {
        throw new HttpError(400, 'day.meals に置き換える料理を1品以上指定してください。');
      }
      if (date) day.date = date;
      const menu = await db.updateMenuDay(id, day, userId);
      if (!menu) throw new HttpError(404, '献立または更新する日が見つかりませんでした。');
      return { status: 200, body: { menu } };
    }

    const itemMatch = /^\/api\/menus\/(\d+)\/items\/(\d+)$/.exec(path);
    if (itemMatch) {
      if (method !== 'PATCH') throw new HttpError(405, 'この操作には対応していません。');
      const body = await readJson();
      if (typeof body.checked !== 'boolean') {
        throw new HttpError(400, 'checked は true か false で指定してください。');
      }
      const item = await db.setItemChecked(parseId(itemMatch[1]), parseId(itemMatch[2]), body.checked, userId);
      if (!item) throw new HttpError(404, '買い物リストの項目が見つかりませんでした。');
      return { status: 200, body: { item } };
    }

    throw new HttpError(404, 'APIが見つかりませんでした。');
  };
}
