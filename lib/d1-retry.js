// D1 / SQLite の一時的なエラーを短い間隔で再試行するラッパー。
// 制約違反・SQL 構文・スキーマ不在などの恒久的なエラーは再試行しない。

// 一時的なエラーの判定。D1 / SQLite / Workers ランタイムが返しうる文言を広めに拾う。
// 恒久的なエラー（制約違反・構文・スキーマ不在・権限）は NON_TRANSIENT_RE で先に除外する。
const TRANSIENT_RE =
  /D1_ERROR|network|connection|too many|overloaded|unavailable|timeout|timed out|locked|busy|temporar|internal|reset by peer|fetch failed|socket|terminated|try again|throttl|econn|etimedout|eai_again|interrupted|read.?only|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_READONLY|SQLITE_IOERR/i;
const NON_TRANSIENT_RE = /constraint|unique|syntax error|no such (table|column)|not authorized/i;

/** 一時的な DB エラーかどうか（メッセージベースの判定） */
export function isTransientDbError(err) {
  const message = String(err?.message ?? err ?? '');
  if (NON_TRANSIENT_RE.test(message)) return false;
  return TRANSIENT_RE.test(message);
}

/**
 * D1 バインディングを包み、first / all / run / batch / exec を一時エラー時だけ再試行する。
 * retries は読み取りの再試行回数、writeRetries は書き込み系（run / raw / batch / exec）の再試行回数
 * （省略時は retries と同じ。書き込みは応答消失時にコミット済みか判別できないため少なくしてよい）。
 * いずれも初回 + retries 回試す。
 */
export function withD1Retry(d1, { retries = 1, writeRetries, delayMs = 100 } = {}) {
  if (!d1) return d1;
  const maxWriteRetries = writeRetries ?? retries;

  const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

  async function exec(operation, maxRetries) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await operation();
      } catch (err) {
        lastError = err;
        if (attempt >= maxRetries || !isTransientDbError(err)) throw err;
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
        return exec(() => raw.first(...args), retries);
      },
      all(...args) {
        return exec(() => raw.all(...args), retries);
      },
      run(...args) {
        return exec(() => raw.run(...args), maxWriteRetries);
      },
      raw(...args) {
        return exec(() => raw.raw(...args), maxWriteRetries);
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
      return exec(() => d1.batch(rawList), maxWriteRetries);
    },
    async exec(sql) {
      return exec(() => d1.exec(sql), maxWriteRetries);
    },
  };
}
