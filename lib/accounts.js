// D1 上のアカウントとセッション（Cloudflare Workers 版）

import { hashPassword, randomHex, safeEqualHex, sha256Hex } from './auth.js';

const ITERATIONS = 50000;
// セッションは90日有効。使うたびに期限を延長する（1日1回まで書き込み）。
export const SESSION_DAYS = 90;
export const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const RENEW_INTERVAL_MS = 24 * 60 * 60 * 1000;

export async function createAccount(d1, username, password) {
  const salt = randomHex(16);
  const passwordHash = await hashPassword(password, salt, ITERATIONS);
  const createdAt = new Date().toISOString();
  let info;
  try {
    info = await d1
      .prepare('INSERT INTO users (username, password_hash, salt, iterations, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(username, passwordHash, salt, ITERATIONS, createdAt)
      .run();
  } catch (err) {
    if (/unique/i.test(String(err?.message))) {
      return { error: 'このメールアドレスは既に使われています。' };
    }
    throw err;
  }
  const userId = Number(info.meta.last_row_id);

  // 最初のアカウントなら、アカウント導入前の献立（user_id なし）を引き継ぐ
  const count = await d1.prepare('SELECT COUNT(*) AS n FROM users').first();
  if (Number(count?.n) === 1) {
    await d1.prepare('UPDATE menus SET user_id = ? WHERE user_id IS NULL').bind(userId).run();
  }
  return { user: { id: userId, username } };
}

export async function verifyLogin(d1, username, password) {
  // 新規登録と同じ上限を超えるパスワードは照合しない（長い入力でのハッシュ計算を避ける）
  if (typeof password !== 'string' || password.length === 0 || password.length > 200) return null;
  // 入力は trim + 小文字化して照合する。以前のユーザー名（大文字を含む場合あり）に備えて、
  // 正規化した値で見つからないときは入力どおりでも照合する。
  const normalize = (value) => String(value ?? '').trim().toLowerCase();
  const normalized = normalize(username);
  const raw = String(username ?? '').trim();
  const lookup = (value) =>
    d1
      .prepare('SELECT id, username, password_hash AS passwordHash, salt, iterations FROM users WHERE username = ?')
      .bind(value)
      .first();
  let row = await lookup(normalized);
  if (!row && raw !== normalized) row = await lookup(raw);
  if (!row) return null;
  const hash = await hashPassword(password, row.salt, Number(row.iterations) || ITERATIONS);
  return safeEqualHex(hash, row.passwordHash) ? { id: row.id, username: row.username } : null;
}

export async function createSession(d1, userId) {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_MS).toISOString();
  await d1.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now.toISOString()).run();
  await d1
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, userId, now.toISOString(), expiresAt)
    .run();
  return token;
}

export async function getUserBySession(d1, token) {
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const row = await d1
    .prepare(
      `SELECT u.id, u.username, s.expires_at AS expiresAt
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(tokenHash, now.toISOString())
    .first();
  if (!row) return null;
  // 使うたびに期限を延長する。ただし1日以内の連続アクセスでは書き込まない。
  const expiresAt = new Date(row.expiresAt).getTime();
  let renewed = false;
  if (Number.isFinite(expiresAt) && expiresAt - now.getTime() < SESSION_MS - RENEW_INTERVAL_MS) {
    const next = new Date(now.getTime() + SESSION_MS).toISOString();
    await d1.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(next, tokenHash).run();
    renewed = true;
  }
  return { id: row.id, username: row.username, renewed };
}

export async function deleteSession(d1, token) {
  if (!token) return;
  const tokenHash = await sha256Hex(token);
  await d1.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}
