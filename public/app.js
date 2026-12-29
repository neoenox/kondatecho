// こんだて帖 — フロントエンド（依存なし・Vanilla JS）

import { dayFixKey, getDayFixState } from './day-fix-state.js';
import { getTermById, segmentText } from './cooking-terms.js';
import { calendarCells, groupDaysByDate, parseISODate, shiftMonth } from './calendar.js';

const app = document.getElementById('app');
const dialog = document.getElementById('recipeDialog');
const dayDetailDialog = document.getElementById('dayDetailDialog');
const dayDialog = document.getElementById('dayFixDialog');
const toastEl = document.getElementById('toast');

const MEAL_SHORT = { breakfast: '朝', lunch: '昼', dinner: '夕', other: '他' };
const MEAL_FULL = { breakfast: '朝食', lunch: '昼食', dinner: '夕食', other: 'その他' };

let config = { aiEnabled: false, model: '', categories: [] };
let routeSeq = 0;

// ---------- DOM ヘルパー ----------

function appendChildren(node, children) {
  for (const child of children) {
    if (child == null || child === false || child === true) continue;
    if (Array.isArray(child)) appendChildren(node, child);
    else if (child instanceof Node) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
}

/** h('div', { class: 'x', onClick: fn }, child1, child2, ...) でDOMを組み立てる */
function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') {
        node.className = value;
      } else if (key === 'dataset') {
        Object.assign(node.dataset, value);
      } else if (key === 'style' && typeof value === 'object') {
        Object.assign(node.style, value);
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === 'innerHTML' || key === 'outerHTML') {
    // innerHTML / outerHTML への代入は XSS の経路になるため拒否する
  } else if (key in node) {
        try {
          node[key] = value;
        } catch {
          node.setAttribute(key, value === true ? '' : value);
        }
      } else {
        node.setAttribute(key, value === true ? '' : value);
      }
    }
  }
  appendChildren(node, children);
  return node;
}

// ---------- 表示用ヘルパー ----------

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtShort(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  return m ? `${Number(m[2])}/${Number(m[3])}` : '';
}

function createdAtLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 保存`;
}

function mealChipClass(type) {
  return type === 'breakfast' || type === 'lunch' || type === 'dinner' ? type : 'other';
}

function servingsLabel(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  return /^\d+(\.\d+)?$/.test(s) ? `${s}人分` : s;
}

function periodRange(start, end) {
  if (!start) return '日付未定';
  if (!end || end === start) return fmtShort(start);
  return `${fmtShort(start)} 〜 ${fmtShort(end)}`;
}

function shopRemainText(remaining, total) {
  if (remaining === 0) return `ぜんぶチェック済み（${total}品）`;
  return `残り ${remaining} 品 / 全 ${total} 品`;
}

function progressPercent(checked, total) {
  return total > 0 ? Math.round((checked / total) * 100) : 0;
}

function chatgptUrl(prompt) {
  return `https://chatgpt.com/?q=${encodeURIComponent(prompt)}`;
}

// ---------- API・トースト ----------

async function api(path, { method = 'GET', body } = {}) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error('サーバーに接続できませんでした。アプリが起動しているか確認してください。');
  }
  if (res.status === 204) return null;
  let data = {};
  try {
    data = await res.json();
  } catch {
    if (res.ok) throw new Error('サーバーの応答を読み取れませんでした。');
    data = {};
  }
  if (!res.ok) {
    let message = (data && data.error) || `通信に失敗しました（${res.status}）`;
    if (res.status >= 500 && !message.includes('もう一度お試しください')) {
      message = `${message} 少し待ってから、もう一度お試しください。`;
    }
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('サーバーから想定外の応答が返りました。');
  }
  return data;
}

let toastTimer = null;
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2800);
}

function showLoading() {
  app.replaceChildren(h('p', { class: 'loading' }, '読み込み中…'));
}

function renderError(message) {
  app.replaceChildren(
    h('div', { class: 'empty-card error-card' },
      h('h2', { class: 'empty-title' }, '読み込めませんでした'),
      h('p', { class: 'empty-lead' }, message),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => route() }, 'もう一度読み込む'),
        h('a', { class: 'btn btn-ghost', href: '#/' }, '献立一覧へ戻る'))),
  );
}

function setBtnBusy(btn, busy, busyLabel, idleLabel) {
  btn.disabled = busy;
  if (busy) btn.replaceChildren(h('span', { class: 'spinner', 'aria-hidden': 'true' }), document.createTextNode(busyLabel));
  else btn.textContent = idleLabel;
}

function setStatus(el, kind, message, spinning = false) {
  if (!el) return;
  el.className = kind ? `form-status ${kind}` : 'form-status';
  const nodes = spinning ? [h('span', { class: 'spinner', 'aria-hidden': 'true' })] : [];
  if (message) nodes.push(document.createTextNode(message));
  el.replaceChildren(...nodes);
}

function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand('copy');
  } finally {
    area.remove();
  }
}

// ---------- ルーティング ----------

function updateFeedbackLink(path) {
  const el = document.getElementById('feedbackLink');
  if (!el) return;
  const labels = { '/': '献立一覧', '/new': '新しい献立' };
  const label = labels[path] || (/^\/menu\/\d+$/.test(path) ? '献立の詳細' : path);
  el.href = `/feedback?page=${encodeURIComponent(`こんだて帖: ${label}`)}`;
}

async function route() {
  const seq = ++routeSeq;
  window.scrollTo(0, 0);
  const hash = location.hash.replace(/^#/, '');
  const path = hash || '/';
  updateFeedbackLink(path);
  if (path === '/' || path === '') {
    await renderHome(seq);
    return;
  }
  if (path === '/new') {
    await renderNew(seq);
    return;
  }
  const match = /^\/menu\/(\d+)$/.exec(path);
  if (match) {
    const id = Number(match[1]);
    if (!Number.isSafeInteger(id) || id <= 0) {
      if (seq === routeSeq) renderError('ページが見つかりませんでした。');
      return;
    }
    await renderDetail(seq, id);
    return;
  }
  if (seq === routeSeq) renderError('ページが見つかりませんでした。');
}

// ---------- ホーム（保存した献立の一覧） ----------

async function renderHome(seq) {
  showLoading();
  let data;
  try {
    data = await api('/api/menus');
  } catch (err) {
    if (seq === routeSeq) renderError(err.message);
    return;
  }
  if (seq !== routeSeq) return;
  const menus = Array.isArray(data.menus) ? data.menus.filter((m) => m && typeof m === 'object') : [];

  const hero = h('section', { class: 'hero' },
    h('p', { class: 'hero-kicker' }, 'MEAL PLANNER'),
    h('h1', { class: 'hero-title' }, '今日のごはんを、ひと帖に。'),
    h('p', { class: 'hero-lead' }, 'ChatGPTに献立・レシピ・買い物リストを作ってもらい、献立表として保存できるアプリです。レシピを見ながら料理して、買い物リストでチェックするまでを1か所にまとめます。'),
    h('div', { class: 'hero-actions' },
      h('a', { class: 'btn btn-primary', href: '#/new' }, '＋ 新しい献立をつくる'),
      menus.length > 0 ? h('span', { class: 'hero-hint' }, '保存した献立は下の一覧から開けます') : null));

  let listSection;
  if (menus.length === 0) {
    listSection = h('section', { class: 'empty-card' },
      h('h2', { class: 'empty-title' }, 'まだ献立表がありません'),
      h('p', { class: 'empty-lead' }, '3ステップで、ChatGPTの献立を保存できます。'),
      h('ol', { class: 'empty-steps' },
        h('li', {},
          h('span', { class: 'step-badge', 'aria-hidden': 'true' }, '1'),
          h('div', {}, h('strong', {}, '条件をきめる'), h('span', {}, '開始日・作る食事・日数・人数・希望を入力'))),
        h('li', {},
          h('span', { class: 'step-badge', 'aria-hidden': 'true' }, '2'),
          h('div', {}, h('strong', {}, 'ChatGPTに送る'), h('span', {}, '「ChatGPTで開く」を押してプロンプトを送信'))),
        h('li', {},
          h('span', { class: 'step-badge', 'aria-hidden': 'true' }, '3'),
          h('div', {}, h('strong', {}, '返答を保存する'), h('span', {}, '返答を貼り付けて取り込み、献立表として保存')))),
      h('a', { class: 'btn btn-primary', href: '#/new' }, '＋ 新しい献立をつくる'));
  } else {
    listSection = h('section', {},
      h('div', { class: 'section-head' },
        h('h2', { class: 'section-title' }, '保存した献立'),
        h('span', { class: 'section-count' }, `${menus.length} 帖`)),
      menus.length > 1
        ? h('p', { class: 'reorder-hint' }, 'カード右上のつまみをドラッグして並べ替えできます（キーボードはつまみにフォーカスして ↑↓ キー）。')
        : null,
      h('div', { class: 'menu-grid' }, menus.map((menu) => menuCard(menu))));
  }

  app.replaceChildren(hero, listSection);
}

function menuCard(menu) {
  const href = `#/menu/${menu.id}`;
  const remaining = menu.itemCount - menu.checkedCount;
  let shopStat = '買い物リストなし';
  if (menu.itemCount > 0) shopStat = remaining === 0 ? '買い物リスト完了' : `買い物 残り ${remaining}品`;
  const card = h('article', { class: 'menu-card', dataset: { menuId: String(menu.id) } },
    h('div', { class: 'menu-card-top' },
      h('span', { class: 'card-period' }, periodRange(menu.startDate, menu.endDate)),
      h('button', {
        class: 'drag-handle',
        type: 'button',
        'aria-label': `「${menu.title}」を並べ替える（ドラッグ、または矢印キー）`,
        title: 'ドラッグ、または ↑↓ キーで並べ替え',
        onPointerDown: (event) => startMenuDrag(event, card),
        onKeyDown: (event) => handleMenuReorderKey(event, card),
      }, h('span', { class: 'drag-grip', 'aria-hidden': 'true' }))),
    h('h3', { class: 'menu-card-title' }, h('a', { href }, menu.title)),
    h('div', { class: 'menu-card-stats' },
      h('span', {}, `${menu.dayCount}日分`),
      h('span', {}, `料理 ${menu.mealCount}品`),
      h('span', {}, shopStat)),
    h('div', { class: 'menu-card-foot' },
      h('span', { class: 'menu-card-date' }, createdAtLabel(menu.createdAt)),
      h('div', { class: 'menu-card-actions' },
        h('button', { class: 'card-delete', type: 'button', 'aria-label': `「${menu.title}」を削除`, onClick: () => handleDelete(menu) }, '削除'),
        h('a', { class: 'card-open', href, 'aria-label': `「${menu.title}」を開く` }, '開く →'))));
  return card;
}

// ---------- 献立一覧の並び替え（ドラッグ＆ドロップ・キーボード） ----------

let dragState = null;
let orderSaveTail = Promise.resolve();

function cardMenuIds(grid) {
  return [...grid.querySelectorAll('.menu-card')].map((card) => Number(card.dataset.menuId));
}

/** 並び順をサーバーに保存する。続けて操作しても最後の並び順が残るように順番に送る。 */
function queueOrderSave(grid, successMessage) {
  const run = async () => {
    if (!grid.isConnected) return;
    const ids = cardMenuIds(grid);
    try {
      await api('/api/menus/order', { method: 'PATCH', body: { ids } });
      if (successMessage) toast(successMessage);
    } catch (err) {
      toast(`並び順を保存できませんでした: ${err.message}`);
      const hash = location.hash;
      if (grid.isConnected && (hash === '' || hash === '#/' || hash === '#/')) route();
    }
  };
  const current = orderSaveTail.then(run).catch(() => {});
  orderSaveTail = current;
  // キューが空になったら参照を解放してメモリ蓄積を防ぐ
  current.then(() => {
    if (orderSaveTail === current) orderSaveTail = Promise.resolve();
  });
  return current;
}

function startMenuDrag(event, card) {
  if (dragState) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const grid = card.parentElement;
  if (!grid || !grid.classList.contains('menu-grid')) return;
  event.preventDefault();
  const handle = event.currentTarget;
  handle.focus({ preventScroll: true });

  const rect = card.getBoundingClientRect();
  const ghost = card.cloneNode(true);
  ghost.classList.add('menu-card-ghost');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  document.body.appendChild(ghost);

  dragState = {
    card,
    grid,
    ghost,
    pointerId: event.pointerId,
    offsetX: event.clientX - rect.left,
    offsetY: event.clientY - rect.top,
    initialOrder: cardMenuIds(grid).join(','),
    drop: null,
  };
  card.classList.add('dragging');
  grid.classList.add('is-reordering');
  try {
    handle.setPointerCapture(event.pointerId);
  } catch {
    // ポインタキャプチャ非対応でも document の pointermove で追跡する
  }
  document.addEventListener('pointermove', onDragMove);
  document.addEventListener('pointerup', onDragEnd);
  document.addEventListener('pointercancel', onDragCancel);
  positionDragGhost(event.clientX, event.clientY);
  updateDropTarget(event.clientX, event.clientY);
}

function positionDragGhost(x, y) {
  if (!dragState) return;
  dragState.ghost.style.left = `${x - dragState.offsetX}px`;
  dragState.ghost.style.top = `${y - dragState.offsetY}px`;
}

function clearDropMarks(grid) {
  for (const el of grid.querySelectorAll('.drop-before, .drop-after')) {
    el.classList.remove('drop-before', 'drop-after');
  }
}

function updateDropTarget(x, y) {
  const { grid, card } = dragState;
  clearDropMarks(grid);
  const cards = [...grid.querySelectorAll('.menu-card')].filter((candidate) => candidate !== card);
  if (cards.length === 0) {
    dragState.drop = null;
    return;
  }
  let nearest = null;
  let nearestDistance = Infinity;
  for (const candidate of cards) {
    const r = candidate.getBoundingClientRect();
    const distance = (x - (r.left + r.width / 2)) ** 2 + (y - (r.top + r.height / 2)) ** 2;
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = candidate;
    }
  }
  const r = nearest.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const band = r.height * 0.25;
  let after;
  if (y < cy - band) after = false;
  else if (y > cy + band) after = true;
  else after = x > cx;
  nearest.classList.add(after ? 'drop-after' : 'drop-before');
  dragState.drop = { target: nearest, after };
}

function onDragMove(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  event.preventDefault();
  positionDragGhost(event.clientX, event.clientY);
  updateDropTarget(event.clientX, event.clientY);
}

function finishDrag() {
  const state = dragState;
  if (!state) return null;
  dragState = null;
  document.removeEventListener('pointermove', onDragMove);
  document.removeEventListener('pointerup', onDragEnd);
  document.removeEventListener('pointercancel', onDragCancel);
  state.ghost.remove();
  state.card.classList.remove('dragging');
  state.grid.classList.remove('is-reordering');
  clearDropMarks(state.grid);
  return state;
}

function onDragEnd(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  const state = finishDrag();
  if (!state) return;
  const { card, grid, drop, initialOrder } = state;
  if (drop && drop.target.isConnected) {
    grid.insertBefore(card, drop.after ? drop.target.nextSibling : drop.target);
  }
  if (cardMenuIds(grid).join(',') !== initialOrder) {
    queueOrderSave(grid, '並び順を保存しました');
  }
}

function onDragCancel(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  finishDrag();
}

function handleMenuReorderKey(event, card) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  let dir = 0;
  if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') dir = -1;
  else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') dir = 1;
  if (dir === 0) return;
  event.preventDefault();
  const grid = card.parentElement;
  if (!grid) return;
  const cards = [...grid.querySelectorAll('.menu-card')];
  const index = cards.indexOf(card);
  const nextIndex = index + dir;
  if (index < 0 || nextIndex < 0 || nextIndex >= cards.length) return;
  grid.insertBefore(card, dir < 0 ? cards[nextIndex] : cards[nextIndex].nextSibling);
  card.querySelector('.drag-handle')?.focus({ preventScroll: true });
  const title = card.querySelector('.menu-card-title')?.textContent?.trim() || '献立';
  queueOrderSave(grid, `「${title}」を${dir < 0 ? '前' : '後ろ'}に移動しました`);
}

async function handleDelete(menu) {
  const ok = window.confirm(`「${menu.title}」を削除しますか？\n買い物リストのチェック内容も一緒に削除されます。`);
  if (!ok) return;
  try {
    await api(`/api/menus/${menu.id}`, { method: 'DELETE' });
    toast('献立を削除しました');
    if (location.hash.startsWith('#/menu/')) {
      location.hash = '#/';
    } else {
      route();
    }
  } catch (err) {
    toast(`削除できませんでした: ${err.message}`);
  }
}

// ---------- 新しい献立 ----------

const newForm = {
  startDate: todayISO(),
  meals: ['breakfast', 'lunch', 'dinner'],
  days: '7',
  servings: '2',
  notes: '',
};
let promptText = '';
let promptTimer = null;
let previewState = null;
let importBusy = false;
let saveBusy = false;
let promptSeq = 0;

function formPayload() {
  return {
    startDate: newForm.startDate || undefined,
    meals: newForm.meals,
    days: newForm.days === '' ? 7 : Number(newForm.days),
    servings: newForm.servings === '' ? 2 : Number(newForm.servings),
    notes: newForm.notes,
  };
}

// 次回も同じ条件で作れるように、献立を保存するときに残す入力内容
function formPrefs() {
  const { meals, days, servings, notes } = formPayload();
  return { meals, days, servings, notes };
}

function refreshPrompt() {
  clearTimeout(promptTimer);
  promptTimer = setTimeout(loadPrompt, 200);
}

async function loadPrompt() {
  const seq = ++promptSeq;
  let text;
  let ok = true;
  try {
    const res = await api('/api/prompt', { method: 'POST', body: formPayload() });
    text = res.prompt;
  } catch (err) {
    text = `プロンプトの準備に失敗しました: ${err.message}`;
    ok = false;
  }
  if (seq !== promptSeq) return; // 入力が続いているときは最新の結果だけ反映する
  promptText = ok ? text : '';
  const box = document.getElementById('promptBox');
  if (box) box.textContent = text;
  const openBtn = document.getElementById('openChatGPT');
  if (openBtn) openBtn.href = promptText ? chatgptUrl(promptText) : '#';
}

async function renderNew(seq) {
  if (seq !== routeSeq) return;
  const promptBox = h('pre', { class: 'prompt-box', id: 'promptBox', 'aria-live': 'polite' }, promptText || 'プロンプトを準備中…');

  const openBtn = h('a', {
    class: 'btn btn-primary btn-sm',
    id: 'openChatGPT',
    href: promptText ? chatgptUrl(promptText) : '#',
    target: '_blank',
    rel: 'noopener noreferrer',
    onClick: (event) => {
      if (!promptText) {
        event.preventDefault();
        toast('プロンプトを準備中です');
      }
    },
  }, 'ChatGPTで開く ↗');

  const copyBtn = h('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    onClick: async () => {
      if (!promptText) {
        toast('プロンプトを準備中です');
        return;
      }
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(promptText);
        else fallbackCopy(promptText);
        toast('プロンプトをコピーしました');
      } catch {
        fallbackCopy(promptText);
        toast('プロンプトをコピーしました');
      }
    },
  }, 'コピー');

  const formPanel = h('section', { class: 'panel', 'aria-label': '条件とプロンプト' },
    h('h2', { class: 'panel-title' }, h('span', { class: 'step-badge', 'aria-hidden': 'true' }, '1'), '条件をきめる'),
    h('div', { class: 'field' },
      h('label', { for: 'startDate' }, '開始日'),
      h('input', {
        type: 'date',
        id: 'startDate',
        value: newForm.startDate,
        onInput: (event) => {
          newForm.startDate = event.target.value;
          refreshPrompt();
        },
      })),
    h('div', { class: 'field' },
      h('span', { class: 'field-label', id: 'mealsLabel' }, '作る食事'),
      h('div', { class: 'meals-select', role: 'group', 'aria-labelledby': 'mealsLabel' },
        [['breakfast', '朝食'], ['lunch', '昼食'], ['dinner', '夕食']].map(([type, label]) =>
          h('label', { class: 'meal-option' },
            h('input', {
              type: 'checkbox',
              checked: newForm.meals.includes(type),
              onChange: (event) => {
                const next = new Set(newForm.meals);
                if (event.target.checked) next.add(type);
                else next.delete(type);
                if (next.size === 0) {
                  // 最後の1つは外せないようにする
                  event.target.checked = true;
                  toast('作る食事を1つ以上選んでください');
                  return;
                }
                newForm.meals = ['breakfast', 'lunch', 'dinner'].filter((t) => next.has(t));
                refreshPrompt();
              },
            }),
            h('span', {}, label))))),
    h('div', { class: 'field-row' },
      h('div', { class: 'field' },
        h('label', { for: 'days' }, '何日分'),
        h('div', { class: 'input-suffix' },
          h('input', {
            type: 'number', id: 'days', min: 1, max: 14, inputmode: 'numeric', value: newForm.days,
            onInput: (event) => {
              newForm.days = event.target.value;
              refreshPrompt();
            },
          }),
          h('span', {}, '日分'))),
      h('div', { class: 'field' },
        h('label', { for: 'servings' }, '何人分'),
        h('div', { class: 'input-suffix' },
          h('input', {
            type: 'number', id: 'servings', min: 1, max: 10, inputmode: 'numeric', value: newForm.servings,
            onInput: (event) => {
              newForm.servings = event.target.value;
              refreshPrompt();
            },
          }),
          h('span', {}, '人分')))),
    h('div', { class: 'field' },
      h('label', { for: 'notes' }, 'こだわり・希望（任意）'),
      h('textarea', {
        id: 'notes', rows: 3, maxlength: 600,
        placeholder: '例: 節約重視、和食中心、平日は30分以内、魚を2回入れたい',
        onInput: (event) => {
          newForm.notes = event.target.value;
          refreshPrompt();
        },
      }, newForm.notes)),
    h('div', { class: 'substep-head' },
      h('h3', { class: 'substep-title' }, h('span', { class: 'step-badge', 'aria-hidden': 'true' }, '2'), 'ChatGPTにプロンプトを送る'),
      h('div', { class: 'substep-actions' }, openBtn, copyBtn)),
    promptBox,
    h('p', { class: 'hint' },
      '「ChatGPTで開く」を押すと、プロンプトが入力済みの状態でChatGPTが開きます。そのまま送信して、返答が届いたら取り込み欄に貼り付けてください。うまく開かないときは「コピー」して手動で貼り付けてください。'));

  const pasteArea = h('textarea', {
    class: 'paste-area',
    id: 'pasteArea',
    rows: 8,
    spellcheck: false,
    placeholder: 'ChatGPTの返答をそのまま貼り付けてください（```json のコードブロックごとでOK）',
    'aria-label': 'ChatGPTの返答',
  });
  const statusEl = h('div', { class: 'form-status', id: 'importStatus', role: 'status', 'aria-live': 'polite' });
  const parseBtn = h('button', {
    class: 'btn btn-primary',
    type: 'button',
    onClick: () => handleParse({ btn: parseBtn, statusEl, pasteArea }),
  }, '取り込む');
  const apiBtn = h('button', {
    class: 'btn btn-ghost',
    id: 'apiBtn',
    type: 'button',
    disabled: !config.aiEnabled,
    onClick: () => handleGenerate({ btn: apiBtn, statusEl }),
  }, 'OpenAI APIで直接生成');

  const importPanel = h('section', { class: 'panel', 'aria-label': 'ChatGPTの返答の取り込み' },
    h('h2', { class: 'panel-title' }, h('span', { class: 'step-badge', 'aria-hidden': 'true' }, '3'), 'ChatGPTの返答を取り込む'),
    h('div', { class: 'field' },
      h('label', { for: 'pasteArea' }, 'ChatGPTの返答'),
      pasteArea),
    h('div', { class: 'actions' },
      parseBtn,
      h('span', { class: 'hint-inline' }, '返答のJSONを読み取って献立表にします')),
    statusEl,
    h('div', { class: 'divider' }, 'または'),
    h('div', { class: 'api-block' },
      apiBtn,
      config.aiEnabled
        ? h('p', { class: 'hint' }, `このサーバーに設定した OPENAI_API_KEY で直接生成します（モデル: ${config.model}）。`)
        : null));

  const previewArea = h('div', { id: 'previewArea', class: 'preview-area' });

  app.replaceChildren(
    h('section', { class: 'page-head' },
      h('p', { class: 'page-kicker' }, 'NEW MENU'),
      h('h1', { class: 'page-title' }, '新しい献立をつくる'),
      h('p', { class: 'page-lead' }, '条件からプロンプトを作るので、ChatGPTに送って返ってきたJSONを貼り付けるだけ。取り込んだ内容を確認して献立表として保存します。')),
    h('div', { class: 'new-grid' }, formPanel, importPanel),
    previewArea);

  renderPreview(previewArea);
  refreshPrompt();
}

async function handleParse({ btn, statusEl, pasteArea }) {
  if (importBusy) return;
  const seq = routeSeq;
  const text = pasteArea.value.trim();
  if (!text) {
    setStatus(statusEl, 'error', 'ChatGPTの返答を貼り付けてください。');
    pasteArea.focus();
    return;
  }
  importBusy = true;
  setBtnBusy(btn, true, '読み取り中…', '取り込む');
  setStatus(statusEl, 'info', '返答を読み取っています…', true);
  try {
    const res = await api('/api/parse', { method: 'POST', body: { text } });
    if (seq !== routeSeq) return;
    if (!res.plan || !Array.isArray(res.plan.days)) {
      setStatus(statusEl, 'error', '献立データを読み取れませんでした。');
      return;
    }
    previewState = {
      plan: res.plan,
      warnings: res.warnings || [],
      source: 'chatgpt',
      shoppingCount: res.shoppingCount,
      prefs: formPrefs(),
    };
    const mealCount = res.plan.days.reduce((n, day) => n + day.meals.length, 0);
    setStatus(statusEl, 'ok', `読み取りました：${res.plan.days.length}日分・${mealCount}品。プレビューを確認して保存してください。`);
    renderPreview(document.getElementById('previewArea'), { scroll: true });
  } catch (err) {
    setStatus(statusEl, 'error', err.message);
  } finally {
    importBusy = false;
    setBtnBusy(btn, false, '', '取り込む');
  }
}

async function handleGenerate({ btn, statusEl }) {
  if (importBusy) return;
  const seq = routeSeq;
  importBusy = true;
  setBtnBusy(btn, true, '生成中…', 'OpenAI APIで直接生成');
  setStatus(statusEl, 'info', 'OpenAI APIに献立を依頼しています。少しお待ちください…', true);
  try {
    const res = await api('/api/generate', { method: 'POST', body: formPayload() });
    if (seq !== routeSeq) return;
    if (!res.plan || !Array.isArray(res.plan.days)) {
      setStatus(statusEl, 'error', '献立データを読み取れませんでした。');
      return;
    }
    previewState = {
      plan: res.plan,
      warnings: res.warnings || [],
      source: 'api',
      shoppingCount: res.shoppingCount,
      prefs: formPrefs(),
    };
    const mealCount = res.plan.days.reduce((n, day) => n + day.meals.length, 0);
    setStatus(statusEl, 'ok', `生成しました：${res.plan.days.length}日分・${mealCount}品。プレビューを確認して保存してください。`);
    renderPreview(document.getElementById('previewArea'), { scroll: true });
  } catch (err) {
    setStatus(statusEl, 'error', err.message);
  } finally {
    importBusy = false;
    setBtnBusy(btn, false, '', 'OpenAI APIで直接生成');
  }
}

function renderPreview(previewArea, { scroll = false } = {}) {
  if (!previewArea) return;
  if (!previewState) {
    previewArea.replaceChildren();
    return;
  }
  const { plan, warnings = [], shoppingCount } = previewState;
  const days = plan.days || [];
  const mealCount = days.reduce((n, day) => n + day.meals.length, 0);
  const dated = days.map((day) => day.date).filter(Boolean);
  const start = plan.startDate || dated[0] || '';
  const end = dated.length > 0 ? dated[dated.length - 1] : '';

  const chips = [];
  if (start) chips.push(h('span', { class: 'chip' }, periodRange(start, end)));
  chips.push(h('span', { class: 'chip neutral' }, `${days.length}日分`));
  chips.push(h('span', { class: 'chip neutral' }, `料理 ${mealCount}品`));
  if (typeof shoppingCount === 'number') chips.push(h('span', { class: 'chip neutral' }, `買い物リスト ${shoppingCount}品`));

  const saveBtn = h('button', {
    class: 'btn btn-primary',
    type: 'button',
    onClick: () => savePreview(saveBtn, previewArea),
  }, 'この献立を保存する');

  const panel = h('section', { class: 'panel preview', 'aria-label': '保存前のプレビュー' },
    h('div', { class: 'preview-head' },
      h('h2', { class: 'preview-title' }, h('span', { class: 'step-badge', 'aria-hidden': 'true' }, '✓'), '保存前のプレビュー'),
      h('span', { class: 'badge' }, 'まだ保存されていません')),
    h('div', { class: 'field preview-title-field' },
      h('label', { for: 'previewTitle' }, '献立のタイトル'),
      h('input', {
        class: 'preview-title-input', id: 'previewTitle', type: 'text', maxlength: 120, value: plan.title || '献立',
        onInput: (event) => {
          if (previewState) previewState.plan.title = event.target.value;
        },
      })),
    h('div', { class: 'preview-meta' }, chips),
    warnings.length > 0
      ? h('div', { class: 'warnings' }, h('strong', {}, '取り込むときに気になった点'), h('ul', {}, warnings.map((w) => h('li', {}, w))))
      : null,
    h('div', { class: 'preview-days' }, days.map((day, di) => h('div', { class: 'preview-day' },
      h('div', { class: 'preview-day-label' },
        day.date ? `${fmtShort(day.date)}${day.dayLabel ? ` (${day.dayLabel})` : ''}` : day.dayLabel || `${di + 1}日目`),
      h('div', { class: 'preview-day-meals' },
        day.meals.length > 0
          ? day.meals.map((meal) => h('span', { class: 'pv-meal' },
            h('span', { class: 'pv-meal-type' }, MEAL_SHORT[meal.type] || '他'),
            meal.name))
          : h('span', { class: 'muted-text' }, '料理なし'))))),
    h('div', { class: 'actions' },
      saveBtn,
      h('button', {
        class: 'btn btn-ghost',
        type: 'button',
        onClick: () => {
          previewState = null;
          renderPreview(previewArea);
          setStatus(document.getElementById('importStatus'), '', '');
        },
      }, 'プレビューを破棄')),
    h('p', { class: 'hint' }, '保存すると献立一覧に追加され、レシピ表示と買い物リストのチェックができるようになります。'));

  previewArea.replaceChildren(panel);
  if (scroll) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function savePreview(btn, previewArea) {
  if (saveBusy || !previewState) return;
  const state = previewState;
  const title = String(state.plan.title ?? '').trim();
  if (!title) {
    toast('献立のタイトルを入力してください');
    document.getElementById('previewTitle')?.focus();
    return;
  }
  saveBusy = true;
  setBtnBusy(btn, true, '保存中…', 'この献立を保存する');
  try {
    const res = await api('/api/menus', {
      method: 'POST',
      body: { plan: state.plan, source: state.source, prefs: state.prefs },
    });
    if (previewState !== state) return;
    previewState = null;
    toast('献立表を保存しました');
    location.hash = `#/menu/${res.menu.id}`;
  } catch (err) {
    if (previewState !== state) return;
    toast(`保存できませんでした: ${err.message}`);
    setBtnBusy(btn, false, '', 'この献立を保存する');
    renderPreview(previewArea);
  } finally {
    saveBusy = false;
  }
}

// ---------- 献立の詳細 ----------

let detailTab = 'meals';
let currentMenu = null;
let calendarYM = null;
let calendarDays = null;
let calendarError = '';
let calendarLoadSeq = 0;

async function renderDetail(seq, id) {
  detailTab = 'meals';
  currentMenu = null;
  calendarYM = null;
  calendarDays = null;
  calendarError = '';
  calendarLoadSeq++;
  shopQueues.clear();
  showLoading();
  let data;
  try {
    data = await api(`/api/menus/${id}`);
  } catch (err) {
    if (seq !== routeSeq) return;
    renderError(err.status === 404 ? '献立が見つかりませんでした。削除された可能性があります。' : err.message);
    return;
  }
  if (seq !== routeSeq) return;
  const menu = data.menu;
  if (!menu || typeof menu !== 'object' || !Array.isArray(menu.days) || !Array.isArray(menu.shoppingItems)) {
    renderError('献立データを読み取れませんでした。');
    return;
  }
  currentMenu = menu;
  renderDetailView();
}

function switchTab(key) {
  detailTab = key;
  if (key === 'calendar') {
    calendarDays = null;
    calendarError = '';
    loadCalendarData();
  } else {
    renderDetailView();
  }
  const selected = app.querySelector('.tab[aria-selected="true"]');
  if (selected) selected.focus();
}

function renderDetailView() {
  const menu = currentMenu;
  if (!menu) return;
  const remaining = menu.shoppingItems.filter((item) => !item.checked).length;
  const dated = menu.days.map((day) => day.date).filter(Boolean);
  const start = dated[0] || '';
  const end = dated.length > 0 ? dated[dated.length - 1] : '';
  const mealCount = menu.days.reduce((n, day) => n + day.meals.length, 0);

  const meta = [];
  if (start) meta.push(h('span', { class: 'chip' }, periodRange(start, end)));
  meta.push(h('span', { class: 'chip neutral' }, `${menu.days.length}日分`));
  meta.push(h('span', { class: 'chip neutral' }, `料理 ${mealCount}品`));
  meta.push(h('span', { class: 'chip neutral' }, menu.source === 'api' ? 'OpenAI APIで生成' : 'ChatGPTから取り込み'));
  meta.push(h('span', { class: 'menu-card-date' }, createdAtLabel(menu.createdAt)));

  const header = h('section', {},
    h('a', { class: 'back-link', href: '#/' }, '← 献立一覧へ'),
    h('div', { class: 'detail-head' },
      h('div', { class: 'detail-head-main' },
        h('h1', { class: 'detail-title' }, menu.title),
        h('div', { class: 'detail-meta' }, meta)),
      h('div', { class: 'detail-head-actions' },
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => printMenu(menu) }, '印刷 / PDF'),
        h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button', onClick: () => handleDelete(menu) }, 'この献立を削除'))));

  const tabMeals = h('button', {
    class: 'tab', type: 'button', role: 'tab', id: 'tabMeals', 'aria-controls': 'detailBody',
    'aria-selected': detailTab === 'meals' ? 'true' : 'false',
    onClick: () => switchTab('meals'),
  }, '献立表');
  const tabCal = h('button', {
    class: 'tab', type: 'button', role: 'tab', id: 'tabCal', 'aria-controls': 'detailBody',
    'aria-selected': detailTab === 'calendar' ? 'true' : 'false',
    onClick: () => switchTab('calendar'),
  }, 'カレンダー');
  const tabShop = h('button', {
    class: 'tab', type: 'button', role: 'tab', id: 'tabShop', 'aria-controls': 'detailBody',
    'aria-selected': detailTab === 'shop' ? 'true' : 'false',
    onClick: () => switchTab('shop'),
  }, '買い物リスト', h('span', {
    class: 'tab-count', id: 'tabShopCount', hidden: remaining === 0, 'aria-label': `残り${remaining}品`,
  }, `残り${remaining}`));

  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': '表示の切り替え' }, tabMeals, tabCal, tabShop);
  const tabIds = { meals: 'tabMeals', calendar: 'tabCal', shop: 'tabShop' };
  const body = h('div', {
    id: 'detailBody', role: 'tabpanel', 'aria-labelledby': tabIds[detailTab] || 'tabMeals',
  }, detailTab === 'meals'
    ? renderMealsTab(menu)
    : detailTab === 'calendar' ? renderCalendarTab() : renderShopTab(menu));

  app.replaceChildren(header, tabs, body);
}

function printMenu(menu) {
  // 前回の印刷ビューが残っていれば取り除く
  document.querySelectorAll('.print-view').forEach((el) => el.remove());
  const printRoot = document.createElement('div');
  printRoot.className = 'print-view';

  const title = document.createElement('h1');
  title.className = 'print-title';
  title.textContent = menu.title;
  printRoot.appendChild(title);

  const meta = document.createElement('p');
  meta.className = 'print-meta';
  const dated = menu.days.map((d) => d.date).filter(Boolean);
  const start = dated[0] || '';
  const end = dated.length > 0 ? dated[dated.length - 1] : '';
  const mealCount = menu.days.reduce((n, d) => n + d.meals.length, 0);
  const parts = [];
  if (start) parts.push(periodRange(start, end));
  parts.push(`${menu.days.length}日分`);
  parts.push(`料理 ${mealCount}品`);
  parts.push(menu.source === 'api' ? 'OpenAI APIで生成' : 'ChatGPTから取り込み');
  meta.textContent = parts.join('  /  ');
  printRoot.appendChild(meta);

  // 献立表
  for (const day of menu.days) {
    const dayBlock = document.createElement('section');
    dayBlock.className = 'print-day';
    const dayTitle = document.createElement('h2');
    dayTitle.textContent = day.date
      ? `${fmtShort(day.date)}${day.dayLabel ? ` (${day.dayLabel})` : ''}`
      : (day.dayLabel || '日付なし');
    dayBlock.appendChild(dayTitle);
    for (const meal of day.meals) {
      const mealBlock = document.createElement('div');
      mealBlock.className = 'print-meal';
      const mealName = document.createElement('h3');
      mealName.textContent = `${MEAL_FULL[meal.type] || meal.type}  ${meal.name}`;
      mealBlock.appendChild(mealName);
      if (meal.recipe && meal.recipe.servings) {
        const serv = document.createElement('p');
        serv.className = 'print-servings';
        serv.textContent = `分量: ${servingsLabel(meal.recipe.servings)}`;
        mealBlock.appendChild(serv);
      }
      if (meal.recipe && Array.isArray(meal.recipe.ingredients) && meal.recipe.ingredients.length) {
        const ingTitle = document.createElement('p');
        ingTitle.className = 'print-sub';
        ingTitle.textContent = '材料';
        mealBlock.appendChild(ingTitle);
        const ul = document.createElement('ul');
        for (const ing of meal.recipe.ingredients) {
          const li = document.createElement('li');
          // 保存済みの材料は quantity に「200g」のように単位込みで入っている
          const qty = ing.quantity ?? (ing.amount != null && ing.amount !== '' ? `${ing.amount}${ing.unit ? ' ' + ing.unit : ''}` : '');
          li.textContent = `${qty ? `${qty} ` : ''}${ing.name}`;
          ul.appendChild(li);
        }
        mealBlock.appendChild(ul);
      }
      if (meal.recipe && Array.isArray(meal.recipe.steps) && meal.recipe.steps.length) {
        const stepTitle = document.createElement('p');
        stepTitle.className = 'print-sub';
        stepTitle.textContent = '作り方';
        mealBlock.appendChild(stepTitle);
        const ol = document.createElement('ol');
        for (const step of meal.recipe.steps) {
          const li = document.createElement('li');
          li.textContent = step;
          ol.appendChild(li);
        }
        mealBlock.appendChild(ol);
      }
      dayBlock.appendChild(mealBlock);
    }
    printRoot.appendChild(dayBlock);
  }

  // 買い物リスト
  if (menu.shoppingItems && menu.shoppingItems.length) {
    const shopSection = document.createElement('section');
    shopSection.className = 'print-shop';
    const shopTitle = document.createElement('h2');
    shopTitle.textContent = '買い物リスト';
    shopSection.appendChild(shopTitle);
    const groups = new Map();
    for (const item of menu.shoppingItems) {
      const cat = item.category || 'その他';
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(item);
    }
    for (const [cat, items] of groups) {
      const catTitle = document.createElement('h3');
      catTitle.textContent = cat;
      shopSection.appendChild(catTitle);
      const ul = document.createElement('ul');
      for (const item of items) {
        const li = document.createElement('li');
        const qty = item.quantity ?? (item.amount != null && item.amount !== '' ? `${item.amount}${item.unit ? ' ' + item.unit : ''}` : '');
        li.textContent = `${item.checked ? '✓ ' : ''}${qty ? `${qty} ` : ''}${item.name}`;
        ul.appendChild(li);
      }
      shopSection.appendChild(ul);
    }
    printRoot.appendChild(shopSection);
  }

  document.body.appendChild(printRoot);
  document.body.classList.add('printing');
  const cleanup = () => {
    document.body.classList.remove('printing');
    if (printRoot.parentNode) printRoot.parentNode.removeChild(printRoot);
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);
  window.focus();
  setTimeout(() => window.print(), 50);
}

function menuSlotTypes(menu) {
  const presentTypes = new Set();
  for (const day of menu.days) {
    for (const meal of day.meals) presentTypes.add(meal.type);
  }
  // 選んで作る食事だけを表示する（例: 昼食だけの献立なら昼の行だけ）
  const slotTypes = ['breakfast', 'lunch', 'dinner'].filter((type) => presentTypes.has(type));
  return slotTypes.length > 0 ? slotTypes : ['breakfast', 'lunch', 'dinner'];
}

function dayRows(day, slotTypes, onMeal = null) {
  const used = new Set();
  const rows = [];
  for (const type of slotTypes) {
    const meal = day.meals.find((m) => m.type === type && !used.has(m));
    if (meal) {
      used.add(meal);
      rows.push(mealRow(meal, day, onMeal));
    } else {
      rows.push(emptyMealRow(type));
    }
  }
  for (const meal of day.meals) {
    if (!used.has(meal)) rows.push(mealRow(meal, day, onMeal));
  }
  return rows;
}

function renderMealsTab(menu) {
  if (menu.days.length === 0) {
    return h('div', { class: 'empty-card' }, h('p', { class: 'empty-lead' }, '献立の日付が登録されていません。'));
  }
  const slotTypes = menuSlotTypes(menu);

  const grid = h('div', { class: 'days-grid' }, menu.days.map((day, di) => {
    const rows = dayRows(day, slotTypes);
    return h('article', { class: 'day-card' },
      h('header', { class: 'day-head' },
        h('div', { class: 'day-date' },
          day.date ? fmtShort(day.date) : `${di + 1}日目`,
          day.date && day.dayLabel ? h('small', {}, `(${day.dayLabel})`) : null),
        h('div', { class: 'day-head-actions' },
          h('button', {
            class: 'day-fix-btn',
            type: 'button',
            'aria-label': `${day.date ? fmtShort(day.date) : `DAY ${di + 1}`}の献立を ChatGPT で修正`,
            onClick: () => openDayFix(di),
          }, 'この日を ChatGPT で修正'),
          h('span', { class: 'day-index' }, `DAY ${String(di + 1).padStart(2, '0')}`))),
      h('ul', { class: 'meal-list' }, rows));
  }));
  return grid;
}

function mealRow(meal, day, onMeal = null) {
  const label = MEAL_FULL[meal.type] || 'その他';
  return h('li', { class: 'meal-row' },
    h('button', {
      class: 'meal-btn',
      type: 'button',
      'aria-label': `${label}：${meal.name}。レシピを見る`,
      onClick: () => {
        if (onMeal) onMeal(meal, day);
        else openRecipe(meal, day);
      },
    },
    h('span', { class: `meal-chip ${mealChipClass(meal.type)}`, 'aria-hidden': 'true' }, MEAL_SHORT[meal.type] || '他'),
    h('span', { class: 'meal-name' }, meal.name),
    h('span', { class: 'meal-arrow', 'aria-hidden': 'true' }, '›')));
}

function emptyMealRow(type) {
  return h('li', { class: 'meal-row empty' },
    h('div', { class: 'meal-btn' },
      h('span', { class: `meal-chip ${mealChipClass(type)}`, 'aria-hidden': 'true' }, MEAL_SHORT[type] || '他'),
      h('span', { class: 'meal-name' }, '—'),
      h('span', { class: 'meal-arrow', 'aria-hidden': 'true' }, '')));
}

// ---------- カレンダー表示 ----------

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

function currentMonthYM() {
  const today = parseISODate(todayISO());
  return today ? { year: today.year, month: today.month } : { year: 1970, month: 1 };
}

function loadCalendarData() {
  const seq = ++calendarLoadSeq;
  calendarError = '';
  calendarDays = null;
  if (detailTab === 'calendar') renderDetailView();
  api('/api/calendar')
    .then((data) => {
      if (seq !== calendarLoadSeq) return;
      calendarDays = Array.isArray(data.days) ? data.days.filter((entry) => entry && typeof entry === 'object') : [];
      if (detailTab === 'calendar') renderDetailView();
    })
    .catch((err) => {
      if (seq !== calendarLoadSeq) return;
      calendarError = err.message;
      if (detailTab === 'calendar') renderDetailView();
    });
}

function calendarSlotTypesMap(entries) {
  const daysByMenu = new Map();
  for (const entry of entries) {
    if (entry.menuId == null) continue;
    if (!daysByMenu.has(entry.menuId)) daysByMenu.set(entry.menuId, []);
    daysByMenu.get(entry.menuId).push(entry);
  }
  const map = new Map();
  for (const [menuId, days] of daysByMenu) map.set(menuId, menuSlotTypes({ days }));
  return map;
}

function changeCalendarMonth(delta, focusId) {
  if (!currentMenu) return;
  if (!calendarYM) calendarYM = currentMonthYM();
  calendarYM = shiftMonth(calendarYM.year, calendarYM.month, delta);
  renderDetailView();
  if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
}

function goCalendarToday() {
  if (!currentMenu) return;
  calendarYM = currentMonthYM();
  renderDetailView();
  document.getElementById('calToday')?.focus({ preventScroll: true });
}

function renderCalendarTab() {
  if (calendarError) {
    return h('section', { class: 'calendar-panel', 'aria-label': '献立カレンダー' },
      h('div', { class: 'empty-card' },
        h('p', { class: 'empty-lead' }, `カレンダーを読み込めませんでした: ${calendarError}`),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => loadCalendarData() }, 'もう一度読み込む')));
  }
  if (calendarDays === null) {
    return h('section', { class: 'calendar-panel', 'aria-label': '献立カレンダー' },
      h('p', { class: 'loading' }, 'カレンダーを読み込み中…'));
  }
  if (!calendarYM) calendarYM = currentMonthYM();
  const { year, month } = calendarYM;
  const byDate = groupDaysByDate(calendarDays);
  const slotTypesByMenu = calendarSlotTypesMap(calendarDays);
  const today = todayISO();

  const head = h('div', { class: 'calendar-head' },
    h('div', { class: 'cal-nav' },
      h('button', {
        class: 'cal-nav-btn', id: 'calPrev', type: 'button', 'aria-label': '前の月',
        onClick: () => changeCalendarMonth(-1, 'calPrev'),
      }, '‹'),
      h('h2', { class: 'cal-month', 'aria-live': 'polite' }, `${year}年${month}月`),
      h('button', {
        class: 'cal-nav-btn', id: 'calNext', type: 'button', 'aria-label': '次の月',
        onClick: () => changeCalendarMonth(1, 'calNext'),
      }, '›'),
      h('button', {
        class: 'cal-today-btn', id: 'calToday', type: 'button',
        onClick: () => goCalendarToday(),
      }, '今日')));

  const weekdays = h('div', { class: 'cal-grid cal-weekdays', 'aria-hidden': 'true' },
    WEEKDAYS.map((label, i) => h('span', {
      class: `cal-weekday${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}`,
    }, label)));

  const cells = calendarCells(year, month).map((cell) => {
    if (!cell.inMonth) return h('div', { class: 'cal-cell is-out', 'aria-hidden': 'true' });
    const entries = byDate.get(cell.date);
    const isToday = cell.date === today;
    const dayNum = h('span', { class: 'cal-daynum' }, String(cell.day));
    if (!entries || entries.length === 0) {
      return h('div', {
        class: `cal-cell is-empty${isToday ? ' is-today' : ''}`,
        dataset: { date: cell.date },
      }, dayNum);
    }
    const meals = entries.flatMap((entry) => (Array.isArray(entry.meals) ? entry.meals : []));
    const timeLabel = cell.date === todayISO() ? '・今日' : '';
    const menuNote = entries.length > 1 ? `（${entries.length}つの献立表）` : '';
    return h('button', {
      class: `cal-cell has-menu${isToday ? ' is-today' : ''}`,
      type: 'button',
      dataset: { date: cell.date },
      'aria-label': `${month}月${cell.day}日の献立を見る（${meals.length}品）${menuNote}${timeLabel}`,
      onClick: () => openCalendarDay(cell.date),
    },
    dayNum,
    h('ul', { class: 'cal-meals' }, meals.map((meal) => h('li', { class: 'cal-meal' },
      h('span', { class: `cal-meal-chip ${mealChipClass(meal.type)}`, 'aria-hidden': 'true' }, MEAL_SHORT[meal.type] || '他'),
      h('span', { class: 'cal-meal-name' }, meal.name)))));
  });

  return h('section', { class: 'calendar-panel', 'aria-label': `${year}年${month}月の献立カレンダー` },
    head,
    weekdays,
    h('div', { class: 'cal-grid cal-days' }, cells),
    h('div', { class: 'cal-legend' },
      h('span', { class: 'cal-legend-item' },
        h('span', { class: 'cal-legend-swatch has-menu', 'aria-hidden': 'true' }), '献立あり'),
      h('span', { class: 'cal-legend-item' },
        h('span', { class: 'cal-legend-swatch', 'aria-hidden': 'true' }), '献立なし'),
      h('span', { class: 'cal-legend-item' },
        h('span', { class: 'cal-legend-swatch is-today', 'aria-hidden': 'true' }), '今日')),
    h('p', { class: 'cal-hint' }, 'すべての献立表の献立をまとめて表示しています。献立のある日を押すと、その日の料理とレシピを確認できます。'));
}

async function openCalendarDay(date) {
  const entries = calendarDays ? calendarDays.filter((entry) => entry && entry.date === date) : [];
  if (entries.length === 0) return;
  const navSeq = routeSeq;
  const menuIds = [...new Set(entries.map((entry) => entry.menuId))];
  let menus;
  try {
    menus = await Promise.all(menuIds.map(async (menuId) => (await api(`/api/menus/${menuId}`)).menu));
  } catch (err) {
    toast(`献立を開けませんでした: ${err.message}`);
    return;
  }
  if (navSeq !== routeSeq) return;
  const menuMap = new Map(menus.map((menu) => [menu.id, menu]));
  const items = [];
  for (const entry of entries) {
    const menu = menuMap.get(entry.menuId);
    if (!menu || !Array.isArray(menu.days)) continue;
    let index = menu.days.findIndex((day) => day.id === entry.id);
    if (index < 0) index = menu.days.findIndex((day) => day.date === entry.date);
    if (index >= 0) items.push({ menu, day: menu.days[index], index });
  }
  if (items.length === 0) {
    toast('この日の献立が見つかりませんでした');
    loadCalendarData();
    return;
  }
  if (dialog.open) dialog.close();
  if (dayDetailDialog.open) dayDetailDialog.close();
  const first = items[0];
  const single = items.length === 1;
  const label = first.day.date
    ? `${fmtShort(first.day.date)}${first.day.dayLabel ? ` (${first.day.dayLabel})` : ''}`
    : (first.day.dayLabel || `${first.index + 1}日目`);
  const mealList = (item) => h('ul', { class: 'meal-list day-detail-list' },
    dayRows(item.day, menuSlotTypes(item.menu), (meal, targetDay) => {
      dayDetailDialog.close();
      openRecipe(meal, targetDay, item.menu);
    }));
  const fixButton = (item) => h('button', {
    class: 'btn btn-ghost btn-sm day-fix-open',
    type: 'button',
    onClick: () => {
      dayDetailDialog.close();
      openDayFix(item.index, item.menu);
    },
  }, 'この日を ChatGPT で修正');

  const headInner = h('header', { class: 'dialog-head' },
    h('div', { class: 'dialog-head-main' },
      h('p', { class: 'dialog-kicker' }, single ? `DAY ${String(first.index + 1).padStart(2, '0')}` : 'この日の献立'),
      h('h2', { class: 'dialog-title', id: 'dayDetailTitle' }, `${label} の献立`)),
    h('div', { class: 'dialog-head-actions' },
      single ? fixButton(first) : null,
      h('button', { class: 'dialog-close', type: 'button', 'aria-label': '閉じる', onClick: () => dayDetailDialog.close() }, '×')));

  const body = single
    ? h('div', { class: 'dialog-body' }, mealList(first))
    : h('div', { class: 'dialog-body' }, items.map((item) => h('section', { class: 'day-detail-group' },
      h('div', { class: 'day-detail-group-head' },
        h('h3', { class: 'day-detail-menu' }, item.menu.title),
        fixButton(item)),
      mealList(item))));

  const inner = h('div', { class: 'dialog-inner' }, headInner, body);
  dayDetailDialog.replaceChildren(inner);
  dayDetailDialog.showModal();
}

// ---------- 料理用語のリンクと解説（ツールチップ） ----------

const SVG_NS = 'http://www.w3.org/2000/svg';
let termPopover = null;
let termPopoverAnchor = null;

function svgNode(shape) {
  const node = document.createElementNS(SVG_NS, shape.tag);
  for (const [key, value] of Object.entries(shape)) {
    if (key === 'tag' || key === 'children' || value == null) continue;
    node.setAttribute(key, String(value));
  }
  if (Array.isArray(shape.children)) {
    for (const child of shape.children) node.appendChild(svgNode(child));
  }
  return node;
}

function termFigure(term) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 96 72');
  svg.setAttribute('class', 'term-figure');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const shapes = term && term.figure && Array.isArray(term.figure.shapes) ? term.figure.shapes : [];
  for (const shape of shapes) svg.appendChild(svgNode(shape));
  return svg;
}

/** 本文の文字列を、用語だけ押せるボタンにして返す（HTML は組み立てない） */
function termTextNodes(text) {
  if (typeof text !== 'string') return text;
  return segmentText(text).map((segment) => {
    if (segment.type !== 'term') return segment.text;
    return h('button', {
      class: 'term-link',
      type: 'button',
      'data-term-id': segment.termId,
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      onClick: (event) => openTermPopover(segment.termId, event.currentTarget),
    }, segment.text);
  });
}

function closeTermPopover({ restoreFocus = false } = {}) {
  if (!termPopover) return;
  const anchor = termPopoverAnchor;
  termPopover.remove();
  termPopover = null;
  termPopoverAnchor = null;
  if (anchor && anchor.isConnected) {
    anchor.setAttribute('aria-expanded', 'false');
    if (restoreFocus) anchor.focus({ preventScroll: true });
  }
}

/** 画面の外にはみ出さないように置く（上に置けないときは下に出す） */
function placeTermPopover(popover, anchor) {
  const margin = 10;
  const rect = anchor.getBoundingClientRect();
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  let left = rect.left + rect.width / 2 - width / 2;
  left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - width - margin));
  let top = rect.top - height - 8;
  if (top < margin) top = rect.bottom + 8;
  if (top + height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - height - margin);
  }
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

function openTermPopover(termId, anchor) {
  if (termPopover && termPopoverAnchor === anchor) {
    closeTermPopover({ restoreFocus: true });
    return;
  }
  closeTermPopover();
  const term = getTermById(termId);
  if (!term) return;
  const popover = h('div', {
    class: 'term-popover',
    role: 'dialog',
    'aria-modal': 'false',
    'aria-label': `${term.term}の解説`,
  },
  h('div', { class: 'term-popover-head' },
    h('strong', { class: 'term-popover-title' }, term.term),
    h('button', {
      class: 'term-popover-close',
      type: 'button',
      'aria-label': '解説を閉じる',
      onClick: () => closeTermPopover({ restoreFocus: true }),
    }, '×')),
  h('div', { class: 'term-popover-figure' }, termFigure(term)),
  term.summary ? h('p', { class: 'term-popover-summary' }, term.summary) : null,
  h('ul', { class: 'term-popover-list' }, (term.description || []).map((line) => h('li', {}, line))));
  // レシピは <dialog> で開くため、解説も同じ dialog の中に置かないと隠れる
  (dialog.open ? dialog : document.body).appendChild(popover);
  termPopover = popover;
  termPopoverAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  placeTermPopover(popover, anchor);
  popover.querySelector('.term-popover-close')?.focus({ preventScroll: true });
}

// 別の場所を押す・Escape・スクロールで閉じる
window.addEventListener('keydown', (event) => {
  if (!termPopover || event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  closeTermPopover({ restoreFocus: true });
}, true);

document.addEventListener('pointerdown', (event) => {
  if (!termPopover) return;
  const target = event.target;
  if (termPopover.contains(target)) return;
  if (target instanceof Element && target.closest('.term-link')) return;
  closeTermPopover();
});

document.addEventListener('scroll', () => {
  if (termPopover) closeTermPopover();
}, true);

window.addEventListener('resize', () => closeTermPopover());

dialog.addEventListener('close', () => closeTermPopover());

function openRecipe(meal, day, menu = currentMenu) {
  const recipe = meal.recipe && typeof meal.recipe === 'object' ? meal.recipe : {};
  const ingredients = Array.isArray(recipe.ingredients) ? recipe.ingredients.filter((ing) => ing && ing.name) : [];
  const steps = Array.isArray(recipe.steps) ? recipe.steps.filter(Boolean) : [];
  const prep = Array.isArray(recipe.prep) ? recipe.prep.filter(Boolean) : [];
  const tips = Array.isArray(recipe.tips) ? recipe.tips.filter(Boolean) : [];
  const makeAhead = typeof recipe.makeAhead === 'string' ? recipe.makeAhead.trim() : '';
  const servings = servingsLabel(recipe.servings);
  const hasAny = Boolean(
    servings || recipe.timeMinutes || ingredients.length > 0 || steps.length > 0 || prep.length > 0 || tips.length > 0 || makeAhead,
  );

  const kickerParts = [];
  if (day.date) kickerParts.push(`${fmtShort(day.date)}${day.dayLabel ? ` (${day.dayLabel})` : ''}`);
  else if (day.dayLabel) kickerParts.push(day.dayLabel);
  kickerParts.push(MEAL_FULL[meal.type] || 'その他');

  const chips = [];
  if (servings) chips.push(h('span', { class: 'chip' }, servings));
  if (recipe.timeMinutes) chips.push(h('span', { class: 'chip neutral' }, `調理 約${recipe.timeMinutes}分`));
  if (ingredients.length > 0) chips.push(h('span', { class: 'chip neutral' }, `材料 ${ingredients.length}品`));

  const bodyChildren = [];
  if (hasAny) {
    if (ingredients.length > 0) {
      bodyChildren.push(h('section', { class: 'dialog-section' },
        h('h3', {}, '材料'),
        h('table', { class: 'ing-table' },
          h('thead', {}, h('tr', {},
            h('th', { scope: 'col' }, '材料'),
            h('th', { scope: 'col' }, servings ? `分量（${servings}）` : '分量'))),
          h('tbody', {}, ingredients.map((ing) => h('tr', {},
            h('td', {}, ing.name, ing.category ? h('span', { class: 'ing-cat' }, ing.category) : null),
            h('td', {}, ing.quantity || '—')))))));
    }
    if (prep.length > 0) {
      bodyChildren.push(h('section', { class: 'dialog-section' },
        h('h3', {}, '下ごしらえ'),
        h('ul', { class: 'tips-list prep-list' }, prep.map((item) => h('li', {}, termTextNodes(item))))));
    }
    if (steps.length > 0) {
      bodyChildren.push(h('section', { class: 'dialog-section' },
        h('h3', {}, '作り方'),
        h('ol', { class: 'steps' }, steps.map((step) => h('li', {}, termTextNodes(step))))));
    }
    if (tips.length > 0) {
      bodyChildren.push(h('section', { class: 'dialog-section' },
        h('h3', {}, 'コツ・失敗しにくい点'),
        h('ul', { class: 'tips-list' }, tips.map((tip) => h('li', {}, termTextNodes(tip))))));
    }
    if (makeAhead) {
      bodyChildren.push(h('section', { class: 'dialog-section' },
        h('h3', {}, '作り置き・保存'),
        h('p', { class: 'make-ahead' }, termTextNodes(makeAhead))));
    }
    if (ingredients.length === 0) bodyChildren.push(h('p', { class: 'muted-text' }, '材料の登録はありません。'));
    if (steps.length === 0) bodyChildren.push(h('p', { class: 'muted-text' }, '作り方の登録はありません。'));
  } else {
    bodyChildren.push(h('p', { class: 'recipe-note' }, 'この料理のレシピは登録されていません。'));
  }

  const inner = h('div', { class: 'dialog-inner' },
    h('header', { class: 'dialog-head' },
      h('div', { class: 'dialog-head-main' },
        h('p', { class: 'dialog-kicker' }, kickerParts.join(' · ')),
        h('h2', { class: 'dialog-title', id: 'recipeTitle' }, meal.name),
        chips.length > 0 ? h('div', { class: 'dialog-chips' }, chips) : null),
      h('div', { class: 'dialog-head-actions' },
        h('button', {
          class: 'btn btn-ghost btn-sm day-fix-open',
          type: 'button',
          onClick: () => {
            const index = menu && Array.isArray(menu.days) ? menu.days.indexOf(day) : -1;
            dialog.close();
            if (index >= 0) openDayFix(index, menu);
            else toast('この日の献立が見つかりませんでした');
          },
        }, 'この日を ChatGPT で修正'),
        h('button', { class: 'dialog-close', type: 'button', 'aria-label': '閉じる', onClick: () => dialog.close() }, '×'))),
    h('div', { class: 'dialog-body' }, bodyChildren));

  if (dialog.open) dialog.close();
  dialog.replaceChildren(inner);
  dialog.showModal();
  dialog.querySelector('.dialog-body')?.scrollTo({ top: 0 });
}

function renderShopTab(menu) {
  const items = menu.shoppingItems || [];
  if (items.length === 0) {
    return h('div', { class: 'empty-card' },
      h('h2', { class: 'empty-title' }, '買い物リストは空です'),
      h('p', { class: 'empty-lead' }, '献立のレシピに材料が登録されていると、ここに食材ごとの買い物リストが自動で作られます。'));
  }
  const total = items.length;
  const remaining = items.filter((item) => !item.checked).length;

  const summary = h('div', { class: 'shop-summary' },
    h('div', { class: 'shop-summary-row' },
      h('strong', { class: 'shop-summary-title' }, '買い物リスト'),
      h('span', { class: `shop-remain${remaining === 0 ? ' done' : ''}`, id: 'shopRemainText' }, shopRemainText(remaining, total))),
    h('div', {
      class: 'progress', id: 'shopProgress', role: 'progressbar', 'aria-label': '買い物の進み具合',
      'aria-valuemin': 0, 'aria-valuemax': total, 'aria-valuenow': total - remaining,
    }, h('span', { class: 'progress-bar', id: 'shopProgressBar', style: { width: `${progressPercent(total - remaining, total)}%` } })));

  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item);
  }

  const grid = h('div', { class: 'shop-grid' }, [...groups.entries()].map(([category, groupItems]) => h('section', { class: 'shop-group' },
    h('h3', { class: 'shop-group-title' },
      h('span', {}, category),
      h('span', { class: 'shop-group-count' }, `${groupItems.length}品`)),
    h('ul', { class: 'shop-list' }, groupItems.map((item) => h('li', { class: `shop-item${item.checked ? ' done' : ''}` },
      h('label', { class: 'shop-label' },
        h('input', {
          type: 'checkbox', checked: Boolean(item.checked),
          onChange: (event) => toggleShopItem(menu, item, event),
        }),
        h('span', { class: 'item-name' }, item.name),
        h('span', { class: 'shop-qty' }, item.quantity || '—'))))))));

  return [summary, grid];
}

// 同じ項目の連続操作を直列化し、最後の希望状態だけを保存する
const shopQueues = new Map();

async function toggleShopItem(menu, item, event) {
  const checkbox = event.target;
  const li = checkbox.closest('.shop-item');
  const desired = checkbox.checked;
  item.checked = desired;
  li?.classList.toggle('done', desired);
  updateShopSummary(menu);

  let entry = shopQueues.get(item.id);
  if (!entry) {
    entry = { tail: Promise.resolve(), latest: desired };
    shopQueues.set(item.id, entry);
  }
  entry.latest = desired;
  entry.tail = entry.tail.then(async () => {
    const target = entry.latest;
    try {
      await api(`/api/menus/${menu.id}/items/${item.id}`, { method: 'PATCH', body: { checked: target } });
    } catch (err) {
      // 新しい操作が入っていたら巻き戻さない（その操作の保存結果を待つ）
      if (entry.latest !== target) return;
      item.checked = !target;
      if (checkbox.isConnected) checkbox.checked = !target;
      if (currentMenu === menu) {
        li?.classList.toggle('done', !target);
        updateShopSummary(menu);
      }
      toast(`チェックを保存できませんでした: ${err.message}`);
    }
  });
  await entry.tail;
}

function updateShopSummary(menu) {
  const items = menu.shoppingItems || [];
  const total = items.length;
  const remaining = items.filter((item) => !item.checked).length;

  const remainEl = document.getElementById('shopRemainText');
  if (remainEl) {
    remainEl.textContent = shopRemainText(remaining, total);
    remainEl.classList.toggle('done', remaining === 0);
  }
  const bar = document.getElementById('shopProgressBar');
  if (bar) bar.style.width = `${progressPercent(total - remaining, total)}%`;
  const progress = document.getElementById('shopProgress');
  if (progress) progress.setAttribute('aria-valuenow', String(total - remaining));
  const count = document.getElementById('tabShopCount');
  if (count) {
    count.textContent = `残り${remaining}`;
    count.hidden = remaining === 0;
    count.setAttribute('aria-label', `残り${remaining}品`);
  }
}

// ---------- 1日だけ ChatGPT で修正 ----------

let dayFix = null;
const dayFixStates = new Map();
let dayPromptSeq = 0;
let dayPromptTimer = null;

function dayFixLabel(day, index) {
  if (day.date) return `${fmtShort(day.date)}${day.dayLabel ? ` (${day.dayLabel})` : ''}`;
  return day.dayLabel || `${index + 1}日目`;
}

function dayFixPayload(state = dayFix) {
  const { day } = state;
  const withServings = day.meals.find((meal) => meal.recipe && meal.recipe.servings);
  return {
    date: day.date ?? undefined,
    dayLabel: day.dayLabel ?? undefined,
    meals: day.meals.map((meal) => ({ type: meal.type, name: meal.name, recipe: meal.recipe })),
    servings: withServings ? servingsLabel(withServings.recipe.servings) : undefined,
    notes: newForm.notes,
    extra: state.extra,
  };
}

async function loadDayPrompt() {
  const state = dayFix;
  if (!state) return;
  const seq = ++dayPromptSeq;
  const extra = state.extra;
  let text = '';
  let ok = true;
  try {
    const res = await api('/api/prompt/day', { method: 'POST', body: dayFixPayload(state) });
    text = res.prompt;
  } catch (err) {
    text = `プロンプトの準備に失敗しました: ${err.message}`;
    ok = false;
  }
  if (!state || seq !== dayPromptSeq) return;
  // ダイアログを閉じた後でも、その日の状態には生成結果を残す
  state.prompt = ok ? text : '';
  state.promptExtra = ok ? extra : null;
  if (state !== dayFix || !state.refs) return;
  state.refs.promptBox.textContent = text;
  state.refs.openBtn.href = state.prompt ? chatgptUrl(state.prompt) : '#';
}

function refreshDayPrompt() {
  clearTimeout(dayPromptTimer);
  dayPromptTimer = setTimeout(loadDayPrompt, 250);
}

function openDayFix(index, menu = currentMenu) {
  const day = menu && Array.isArray(menu.days) ? menu.days[index] : null;
  if (!day) return;
  clearTimeout(dayPromptTimer);
  if (dayDialog.open) dayDialog.close();
  const key = dayFixKey(menu, day, index);
  const state = getDayFixState(dayFixStates, key, { menu, day, index });
  dayFix = state;
  buildDayFixDialog();
  dayDialog.showModal();
  if (!state.prompt || state.promptExtra !== state.extra) loadDayPrompt();
}

function buildDayFixDialog() {
  const state = dayFix;
  const label = dayFixLabel(state.day, state.index);

  const extraInput = h('textarea', {
    class: 'day-fix-extra',
    id: 'dayFixExtra',
    rows: 2,
    maxlength: 300,
    placeholder: '例: もっと子どもが食べやすい、豚肉を使わない、時短に',
    'aria-label': 'この日の希望',
    value: state.extra,
    onInput: () => {
      state.extra = extraInput.value;
      refreshDayPrompt();
    },
  });

  const promptBox = h('pre', { class: 'prompt-box', 'aria-live': 'polite' }, state.prompt || 'プロンプトを準備中…');
  const openBtn = h('a', {
    class: 'btn btn-primary btn-sm',
    href: state.prompt ? chatgptUrl(state.prompt) : '#',
    target: '_blank',
    rel: 'noopener noreferrer',
    onClick: (event) => {
      if (!state.prompt) {
        event.preventDefault();
        toast('プロンプトを準備中です');
      }
    },
  }, 'ChatGPTで開く ↗');
  const copyBtn = h('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    onClick: async () => {
      if (!state.prompt) {
        toast('プロンプトを準備中です');
        return;
      }
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(state.prompt);
        else fallbackCopy(state.prompt);
        toast('プロンプトをコピーしました');
      } catch {
        fallbackCopy(state.prompt);
        toast('プロンプトをコピーしました');
      }
    },
  }, 'コピー');

  const pasteArea = h('textarea', {
    class: 'paste-area',
    rows: 7,
    spellcheck: false,
    placeholder: 'ChatGPTの返答をそのまま貼り付けてください（```json のコードブロックごとでOK）',
    'aria-label': 'ChatGPTの返答',
    value: state.reply,
    onInput: () => {
      state.reply = pasteArea.value;
    },
  });
  const statusEl = h('div', { class: 'form-status', role: 'status', 'aria-live': 'polite' });
  const importBtn = h('button', {
    class: 'btn btn-primary',
    type: 'button',
    onClick: () => replaceDay({ btn: importBtn, statusEl, pasteArea }),
  }, 'この日に置き換える');

  state.refs = { promptBox, openBtn, extraInput, statusEl, pasteArea };

  dayDialog.replaceChildren(h('div', { class: 'dialog-inner' },
    h('header', { class: 'dialog-head' },
      h('div', { class: 'dialog-head-main' },
        h('p', { class: 'dialog-kicker' }, `${label} の献立を修正`),
        h('h2', { class: 'dialog-title', id: 'dayFixTitle' }, 'この日だけ ChatGPT で作り直す')),
      h('button', { class: 'dialog-close', type: 'button', 'aria-label': '閉じる', onClick: () => dayDialog.close() }, '×')),
    h('div', { class: 'dialog-body' },
      h('section', { class: 'dialog-section' },
        h('h3', {}, 'この日の希望（任意）'),
        extraInput,
        h('p', { class: 'hint' }, '「もっと子どもが食べやすい」「豚肉を使わない」「時短に」などを書き足すと、その希望をプロンプトに含めます。')),
      h('section', { class: 'dialog-section' },
        h('h3', {}, '追加プロンプト'),
        h('div', { class: 'substep-actions' }, openBtn, copyBtn),
        promptBox),
      h('section', { class: 'dialog-section' },
        h('h3', {}, 'ChatGPTの返答を取り込む'),
        pasteArea,
        h('div', { class: 'actions' }, importBtn, h('span', { class: 'hint-inline' }, '返答の1日分だけを置き換えます')),
        statusEl),
      h('p', { class: 'hint' }, '置き換えると、この日の料理と買い物リストが更新され、ほかの日は変わりません。'))));
}

function applyMenuAfterDayFix(menu) {
  if (currentMenu && currentMenu.id === menu.id) currentMenu = menu;
  calendarDays = null;
  calendarError = '';
  if (detailTab === 'calendar') loadCalendarData();
  else renderDetailView();
}

async function replaceDay({ btn, statusEl, pasteArea }) {
  const state = dayFix;
  if (!state || state.busy) return;
  state.reply = pasteArea.value;
  const text = pasteArea.value.trim();
  if (!text) {
    setStatus(statusEl, 'error', 'ChatGPTの返答を貼り付けてください。');
    pasteArea.focus();
    return;
  }
  state.busy = true;
  setBtnBusy(btn, true, '取り込み中…', 'この日に置き換える');
  setStatus(statusEl, 'info', '返答を読み取っています…', true);
  try {
    const parsed = await api('/api/parse/day', {
      method: 'POST',
      body: { text, date: state.day.date ?? undefined, dayLabel: state.day.dayLabel ?? undefined },
    });
    if (state !== dayFix) {
      state.busy = false;
      return;
    }
    const res = await api(`/api/menus/${state.menu.id}/days`, { method: 'PATCH', body: { day: parsed.day } });
    if (state !== dayFix) {
      state.busy = false;
      if ((currentMenu && currentMenu.id === state.menu.id) || detailTab === 'calendar') {
        applyMenuAfterDayFix(res.menu);
        toast('この日の献立を置き換えました');
      }
      return;
    }
    applyMenuAfterDayFix(res.menu);
    dayFixStates.delete(state.key);
    dayFix = null;
    dayDialog.close();
    toast('この日の献立を置き換えました');
  } catch (err) {
    if (state !== dayFix) return;
    setStatus(statusEl, 'error', err.message);
    setBtnBusy(btn, false, '', 'この日に置き換える');
    state.busy = false;
  }
}

// ---------- 起動 ----------

function applyFormPrefs(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  if (Array.isArray(prefs.meals) && prefs.meals.length > 0) {
    newForm.meals = ['breakfast', 'lunch', 'dinner'].filter((t) => prefs.meals.includes(t));
  }
  if (prefs.days != null) newForm.days = String(prefs.days);
  if (prefs.servings != null) newForm.servings = String(prefs.servings);
  if (typeof prefs.notes === 'string') newForm.notes = prefs.notes;
}

async function init() {
  try {
    const [configRes, prefsRes] = await Promise.allSettled([api('/api/config'), api('/api/prefs')]);
    if (configRes.status === 'fulfilled') config = configRes.value;
    if (config.admin) {
      const actions = document.querySelector('.topbar-actions');
      const feedbackLink = document.getElementById('feedbackLink');
      if (actions && feedbackLink) {
        actions.insertBefore(h('a', { class: 'btn btn-ghost btn-sm', href: '/admin/feedback' }, '要望一覧'), feedbackLink);
      }
    }
    // 前回の「新しい献立」の入力内容があれば、フォームの初期値に使う
    if (prefsRes.status === 'fulfilled') applyFormPrefs(prefsRes.value.prefs);
  } catch {
    // 設定が取れなくても基本機能は動く
  }
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dayDetailDialog.addEventListener('click', (event) => {
    if (event.target === dayDetailDialog) dayDetailDialog.close();
  });
  dayDialog.addEventListener('click', (event) => {
    if (event.target === dayDialog) dayDialog.close();
  });
  dayDialog.addEventListener('close', () => {
    clearTimeout(dayPromptTimer);
    dayFix = null;
  });
  window.addEventListener('hashchange', route);
  await route();
}

init();
