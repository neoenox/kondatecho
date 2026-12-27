import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { COOKING_TERMS, findTerm, findTermIds, getTermById, segmentText } from '../public/cooking-terms.js';
import { createApp } from '../server.js';

const REQUIRED_TERMS = [
  'みじん切り',
  'いちょう切り',
  'せん切り',
  '短冊切り',
  '小口切り',
  '輪切り',
  '乱切り',
  '薄切り',
  'さいの目切り',
  '拍子木切り',
  '色紙切り',
  '角切り',
];

function joined(segments) {
  return segments.map((segment) => segment.text).join('');
}

test('cooking terms: 必要な切り方の用語がそろっている', () => {
  for (const word of REQUIRED_TERMS) {
    const term = findTerm(word);
    assert.ok(term, `${word} が見つかりません`);
    assert.ok(term.id, `${word} に id がありません`);
  }
  // 調理用語もいくつか入っている
  for (const word of ['下味をつける', '油通し', '茹でこぼす']) {
    assert.ok(findTerm(word), `${word} が見つかりません`);
  }
});

test('cooking terms: id は重複せず、解説とイラストがある', () => {
  const ids = new Set();
  for (const term of COOKING_TERMS) {
    assert.match(term.id, /^[a-z0-9-]+$/);
    assert.ok(!ids.has(term.id), `id が重複しています: ${term.id}`);
    ids.add(term.id);
    assert.ok(term.term && term.term.length > 0);
    assert.ok(term.summary && term.summary.length > 0, `${term.term} に summary がありません`);
    assert.ok(Array.isArray(term.description), `${term.term} に description がありません`);
    assert.ok(term.description.length >= 1 && term.description.length <= 3, `${term.term} の説明は1〜3行にしてください`);
    for (const line of term.description) assert.ok(typeof line === 'string' && line.trim().length > 0);

    const shapes = term.figure && term.figure.shapes;
    assert.ok(Array.isArray(shapes) && shapes.length >= 3, `${term.term} のイラストがありません`);
    for (const shape of shapes) {
      assert.ok(typeof shape.tag === 'string' && shape.tag.length > 0, `${term.term} の図形に tag がありません`);
      for (const [key, value] of Object.entries(shape)) {
        assert.ok(!key.startsWith('on'), `${term.term} の図形にイベント属性は使えません`);
        assert.notEqual(String(value).toLowerCase().includes('javascript:'), true);
      }
    }
  }
});

test('cooking terms: 別名は同じ用語に結びつく', () => {
  assert.equal(findTerm('千切り').id, findTerm('せん切り').id);
  assert.equal(findTerm('微塵切り').id, findTerm('みじん切り').id);
  assert.equal(findTerm('賽の目切り').id, findTerm('さいの目切り').id);
  assert.equal(findTerm('ゆでこぼす').id, findTerm('茹でこぼす').id);
  assert.equal(getTermById('mijin-giri').term, 'みじん切り');
  assert.equal(getTermById('unknown-term'), null);
});

test('cooking terms: 本文から用語を見つけて分割する', () => {
  const text = 'たまねぎをみじん切りにして、にんじんはせん切りにする。';
  const segments = segmentText(text);
  assert.equal(joined(segments), text);
  const terms = segments.filter((segment) => segment.type === 'term');
  assert.deepEqual(terms.map((segment) => segment.termId), ['mijin-giri', 'sen-giri']);
  assert.deepEqual(findTermIds(text), ['mijin-giri', 'sen-giri']);
  // 普通の文章はそのまま
  assert.deepEqual(segmentText('よく混ぜます。'), [{ type: 'text', text: 'よく混ぜます。' }]);
  assert.deepEqual(segmentText(''), []);
});

test('cooking terms: 長い用語を優先し、二重にリンクしない', () => {
  const segments = segmentText('にんじんをさいの目切りにする');
  const terms = segments.filter((segment) => segment.type === 'term');
  assert.deepEqual(terms.map((segment) => segment.text), ['さいの目切り']);
  assert.equal(joined(segments), 'にんじんをさいの目切りにする');
});

test('cooking terms: URL・HTMLタグ・すでにリンクの書式には手を付けない', () => {
  for (const text of [
    'https://example.com/みじん切り',
    '<a href="みじん切り">りんく</a>',
    '[みじん切り](https://example.com)',
  ]) {
    const terms = segmentText(text).filter((segment) => segment.type === 'term');
    assert.equal(terms.length, 0, `リンクにしてはいけない: ${text}`);
  }
  // タグの外の用語はリンクにする
  const segments = segmentText('<b>みじん切り</b>にする');
  assert.deepEqual(findTermIds('<b>みじん切り</b>にする'), ['mijin-giri']);
  assert.equal(joined(segments), '<b>みじん切り</b>にする');
});

test('cooking terms: 調理用語も本文から見つかる', () => {
  const ids = findTermIds('鶏肉に下味をつけて、野菜は油通しし、ほうれん草は茹でこぼす。');
  assert.ok(ids.includes(findTerm('下味をつける').id));
  assert.ok(ids.includes(findTerm('油通し').id));
  assert.ok(ids.includes(findTerm('茹でこぼす').id));
});

test('cooking terms: 用語データはローカルサーバーから配信される', async () => {
  const server = createApp({ dbPath: ':memory:', apiKey: '' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/cooking-terms.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /javascript/);
    const body = await res.text();
    assert.match(body, /みじん切り/);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
