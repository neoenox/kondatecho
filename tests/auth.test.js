import test from 'node:test';
import assert from 'node:assert/strict';

import { fromHex, hashPassword, randomHex, safeEqualHex, sha256Hex, toHex } from '../lib/auth.js';

test('auth: hex 変換とランダム値', () => {
  const hex = randomHex(16);
  assert.match(hex, /^[0-9a-f]{32}$/);
  assert.equal(toHex(fromHex(hex)), hex);
  assert.notEqual(randomHex(16), hex);
});

test('auth: PBKDF2 ハッシュは同じ入力で一致し、違えば一致しない', async () => {
  const salt = randomHex(16);
  const a = await hashPassword('correct horse', salt);
  const b = await hashPassword('correct horse', salt);
  const c = await hashPassword('wrong', salt);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 64);
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('auth: safeEqualHex は長さや内容の違いを false にする', () => {
  assert.equal(safeEqualHex('abcd', 'abcd'), true);
  assert.equal(safeEqualHex('abcd', 'abce'), false);
  assert.equal(safeEqualHex('abcd', 'abc'), false);
  assert.equal(safeEqualHex(null, 'abc'), false);
});
