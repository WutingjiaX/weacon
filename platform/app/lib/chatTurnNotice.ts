import { appServerErrorText } from './appServerHistory.mjs';

export type ChatTurnNotice =
  | { kind: 'interrupted'; text: string }
  | { kind: 'error'; text: string; detail?: string };

export function chatNoticeDetail(summary: string, ...values: unknown[]): string | undefined {
  const details = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (text && text !== summary) details.add(text);
  }
  return [...details].join('\n\n') || undefined;
}

/** Pi can prefix either plain text or a JSON error body with the HTTP status. */
export function piModelErrorNotice(text: string) {
  const match = /^(?:HTTP\s+)?([45]\d{2})\b[\s:–-]*(.*)$/is.exec(text);
  if (!match) return undefined;
  const [, code, body] = match;
  let summary = text;
  if (body.startsWith('{')) {
    try {
      const json = JSON.parse(body);
      const message = json.message ?? json.error?.message;
      if (typeof message === 'string' && message.trim()) summary = `${code} ${message.trim()}`;
    } catch { /* Keep the original text for partial or non-JSON responses. */ }
  }
  if (code === '403') return { summary, title: '模型访问被拒绝', hint: '请确认当前账号有权使用该模型。' };
  if (code === '401') return { summary, title: '模型认证失败', hint: '请检查 Pi 的登录状态或 API 密钥。' };
  if (code === '429') return { summary, title: '模型请求受限', hint: '请稍后重试，或检查模型调用额度。' };
  if (code.startsWith('5')) return { summary, title: '模型服务异常', hint: '请稍后重试。' };
  return { summary, title: '模型请求失败' };
}

export function chatTurnNotice(
  payload: { error?: unknown; interrupted?: unknown; orphaned?: unknown },
  fallback: string,
): ChatTurnNotice {
  const text = appServerErrorText(payload.error, fallback);
  // Queue recovery sets both flags when the previous worker is gone.
  const legacyStop = payload.interrupted === undefined && (text === '当前对话已终止' || text === '用户已终止');
  if (payload.orphaned !== true && (payload.interrupted === true || legacyStop)) {
    return { kind: 'interrupted', text: '本轮已停止' };
  }
  return { kind: 'error', text };
}
