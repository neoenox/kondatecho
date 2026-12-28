// GitHub issue 作成（要望フォームの送信時に呼ぶ。トークンがないときは使わない）

export const DEFAULT_GITHUB_REPO = 'neoenox/kondatecho';

const KIND_LABELS = { request: '要望', bug: '不具合', other: 'その他' };
// 種類ごとのラベル。存在しないラベルは作らない（GitHub が無視する）
const KIND_LABELS_FOR_TAGS = { request: 'feedback', bug: 'bug', other: 'other' };

/** issue のタイトル・本文・ラベルを作る */
export function feedbackIssueInfo(entry) {
  const kindLabel = KIND_LABELS[entry.kind] || 'その他';
  const firstLine = String(entry.body ?? '').split('\n')[0].trim() || '詳細';
  const lines = [`種類: ${kindLabel}`, `本文: ${entry.body ?? ''}`];
  if (entry.name) lines.push(`お名前: ${entry.name}`);
  if (entry.contact) lines.push(`連絡先: ${entry.contact}`);
  if (entry.page) lines.push(`送信元: ${entry.page}`);
  if (entry.createdAt) lines.push(`送信日時: ${entry.createdAt}`);
  const title = `[${kindLabel}] ${firstLine}`;
  const labels = KIND_LABELS_FOR_TAGS[entry.kind] ? [KIND_LABELS_FOR_TAGS[entry.kind]] : [];
  return { title, body: lines.join('\n'), labels };
}

/** 指定した要望を GitHub issue として作る。失敗したら throw する */
export async function createFeedbackIssue(entry, token, repo = DEFAULT_GITHUB_REPO) {
  const { title, body, labels } = feedbackIssueInfo(entry);
  const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ title, body, labels }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`GitHub API error: ${res.status}`);
  const data = await res.json();
  if (!data || typeof data.html_url !== 'string' || !/^https:\/\//i.test(data.html_url)) {
    throw new Error('GitHub issue response is invalid');
  }
  return { url: data.html_url };
}
