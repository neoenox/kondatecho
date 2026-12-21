import test from 'node:test';
import assert from 'node:assert/strict';

import { dayFixKey, getDayFixState } from '../public/day-fix-state.js';

const menu = { id: 'menu-1' };
const dayA = { date: '2026-12-16', dayLabel: '水' };
const dayB = { date: '2026-12-17', dayLabel: '木' };

test('dayFixKey: 日付がある日は日付キー、ない日は位置とラベルを使う', () => {
  assert.equal(dayFixKey(menu, dayA, 0), 'menu-1:2026-12-16');
  assert.equal(dayFixKey(menu, { dayLabel: '金' }, 2), 'menu-1:index:2:金');
  assert.notEqual(dayFixKey(menu, { dayLabel: '金' }, 2), dayFixKey(menu, { dayLabel: '金' }, 3));
});

test('getDayFixState: 同じ日の開き直しで要望・プロンプト・返答を残す', () => {
  const states = new Map();
  const key = dayFixKey(menu, dayA, 0);
  const first = getDayFixState(states, key, { menu, day: dayA, index: 0 });
  first.extra = 'もっと子どもが食べやすい';
  first.prompt = 'プロンプト本文';
  first.promptExtra = first.extra;
  first.reply = '{"meals":[]}';
  first.refs = { promptBox: {} };

  const reopened = getDayFixState(states, key, { menu, day: dayA, index: 0 });
  assert.equal(reopened, first);
  assert.equal(reopened.extra, 'もっと子どもが食べやすい');
  assert.equal(reopened.prompt, 'プロンプト本文');
  assert.equal(reopened.reply, '{"meals":[]}');
  assert.equal(reopened.refs, null);
});

test('getDayFixState: 別の日・別の献立の同じ日付では混ざらない', () => {
  const states = new Map();
  const stateA = getDayFixState(states, dayFixKey(menu, dayA, 0), { menu, day: dayA, index: 0 });
  stateA.extra = 'A の希望';
  const stateB = getDayFixState(states, dayFixKey(menu, dayB, 1), { menu, day: dayB, index: 1 });
  stateB.extra = 'B の希望';
  assert.notEqual(stateA, stateB);
  assert.equal(stateA.extra, 'A の希望');

  const otherMenu = { id: 'menu-2' };
  const other = getDayFixState(states, dayFixKey(otherMenu, dayA, 0), { menu: otherMenu, day: dayA, index: 0 });
  assert.notEqual(other, stateA);
  assert.equal(other.extra, '');
});
