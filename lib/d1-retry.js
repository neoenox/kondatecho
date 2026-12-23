// D1 / SQLite の一時的なエラーを短い間隔で再試行するラッパー。
// 制約違反・SQL 構文・スキーマ不在などの恒久的なエラーは再試行しない。

const TRANSIENT_RE = /D1_ERROR|network|connection|too many|overloaded|timeout|timed out|locked|busy|temporar|internal error|reset by peer|fetch failed|SQLITE_BUSY|SQLITE_LOCKED/i;
const NON_TRANSIENT_RE = /constraint|unique|syntax error|no such (table|column)|not authorized|readonly|read-only/i;

/** 一時的な DB エラーかどうか（メッセージベースの判定） */
export function isTransientDbError(err) {
  const message = String(err?.message ?? err ?? '');
  if (NON_TRANSIENT_RE.test(message)) return false;
  return TRANSIENT_RE.test(message);
}

/**
 * D1 バインディングを包み、first / all / run / batch / exec を一時エラー時だけ再試行する。
 * retries は再試行回数（初回 + retries 回試す）。
 */
export function withD1Retry(d1, { retries = 1, delayMs = 100 } = {}) {
  if (!d1) return d1;

  const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

  async function exec(operation) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await operation();
      } catch (err) {
        lastError = err;
        if (attempt >= retries || !isTransientDbError(err)) throw err;
        await sleep(delayMs * (attempt + 1));
      }
    }
    throw lastError;
  }

  const rawStatements = new WeakMap();

  function wrapStatement(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    const wrapped = {
      bind(...args) {
        return wrapStatement(raw.bind(...args));
      },
      first(...args) {
        return exec(() => raw.first(...args));
      },
      all(...args) {
        return exec(() => raw.all(...args));
      },
      run(...args) {
        return exec(() => raw.run(...args));
      },
      raw(...args) {
        return exec(() => raw.raw(...args));
      },
    };
    rawStatements.set(wrapped, raw);
    return wrapped;
  }

  return {
    prepare(sql) {
      return wrapStatement(d1.prepare(sql));
    },
    async batch(statements) {
      const rawList = (statements || []).map((statement) => rawStatements.get(statement) ?? statement);
      return exec(() => d1.batch(rawList));
    },
    async exec(sql) {
      return exec(() => d1.exec(sql));
    },
  };
}
