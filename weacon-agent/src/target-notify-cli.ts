import crypto from 'node:crypto';
import type { Command } from 'commander';
import { readLocalControl } from './local-control.js';
import { validateNotifyEventId, validateTargetNotify } from './notify-target.js';

async function broker(body: Record<string, unknown>) {
  const inTask = process.env.WEACON_TASK_CONTEXT_TOKEN !== undefined;
  const local = inTask ? null : readLocalControl();
  const url = inTask ? process.env.WEACON_AGENT_LOCAL_URL : process.env.WEACON_AGENT_LOCAL_URL || local?.url;
  const token = inTask ? process.env.WEACON_TASK_CONTEXT_TOKEN : local?.token;
  if (!url || !token) throw new Error('指定收件人通知需要运行中的新版 weacon-agent；Task 身份失效时不会回退宿主机身份');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(parsed.hostname) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('通知本机代理必须是回环 HTTP 地址');
  try {
    const response = await fetch(`${parsed.origin}/internal/notify`, { method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (response.status === 404) return { statusCode: 404, body: { ok: false, code: 'NOTIFY_AGENT_UNSUPPORTED', error: '本机常驻 Agent 暂不支持指定收件人通知，请先更新并重启 Agent' } };
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid broker response');
    return { statusCode: response.status, body: raw as Record<string, unknown> };
  } catch {
    return { statusCode: 503, body: { ok: false, status: 'unknown', error: '本机 Agent 响应不可用，请使用 eventId 查询结果后再操作' } };
  }
}
function printResult(result: Awaited<ReturnType<typeof broker>>, eventId: string, json?: boolean): void {
  const body: Record<string, unknown> = { ...result.body, eventId };
  if (json) console.log(JSON.stringify(body));
  else console.log(body.ok === true ? JSON.stringify(body, null, 2) : `${body.error}\neventId=${eventId}`);
  if (result.statusCode >= 400 || body.ok !== true || ['failed', 'partial_failed', 'expired'].includes(String(body.status))) process.exitCode = 1;
}
export async function executeTargetNotify(raw: Record<string, unknown>, json?: boolean): Promise<void> {
  const input = validateTargetNotify({ ...raw, eventId: crypto.randomUUID(), createdAt: new Date().toISOString() });
  printResult(await broker({ operation: 'send', input }), input.eventId, json);
}
export function registerTargetNotifyStatus(program: Command): void {
  program.command('notify-status').description('query an explicit-recipient main Bot notification')
    .requiredOption('--event-id <uuid>', 'eventId returned by notify').option('--json', 'machine-readable result')
    .action(async (opts: { eventId: string; json?: boolean }) => {
      const eventId = validateNotifyEventId(opts.eventId);
      printResult(await broker({ operation: 'status', eventId }), eventId, opts.json);
    });
}
