import 'server-only';
import { LarkApiError } from '../lark/client';
import { sendCardMessage } from '../lark/messages';
import { getAgent } from '../agents/registry';
import { requireMainBotNotifyPermission } from './notify-permissions';
import { TargetNotifyError } from './notify-target';
import { claimTargetNotifyJobs, cleanTargetNotifyHistory, finishTargetNotify, recipientKey, type TargetNotifyJob } from './target-notify-store';

async function deliver(job: TargetNotifyJob): Promise<void> {
  try {
    const agent = await getAgent(job.agent_id);
    if (!agent || agent.owner_sso_id !== job.sender_sso_id) throw new TargetNotifyError(403, 'INVALID_AGENT_OWNER', '开发机已删除或绑定用户已变更');
    await requireMainBotNotifyPermission(job.sender_sso_id);
    const messageId = await sendCardMessage(job.open_id, JSON.parse(job.card_json), recipientKey(job.event_id, job.target_email, job.sender_sso_id));
    if (!messageId) throw new Error('飞书未返回消息 ID');
    await finishTargetNotify(job, 'sent', messageId);
  } catch (error) {
    const terminal = error instanceof TargetNotifyError && error.status < 500
      || error instanceof LarkApiError && (
        (error.httpStatus >= 400 && error.httpStatus < 500 && ![408, 409, 425, 429].includes(error.httpStatus))
        || [230028, 230053, 230099].includes(error.code ?? 0));
    await finishTargetNotify(job, terminal ? 'failed' : 'pending', undefined,
      error instanceof TargetNotifyError ? error.message : terminal ? '飞书拒绝消息，请检查主 Bot 权限、接收人可见范围或卡片内容' : '主 Bot 发送暂时失败，等待重试');
  }
}
export async function drainTargetNotifications(): Promise<void> {
  const jobs = await claimTargetNotifyJobs();
  await Promise.all(jobs.map(deliver));
}
const KEY = Symbol.for('weacon.target-notify.runtime');
type State = { running: boolean; ticks: number; timer?: ReturnType<typeof setInterval> };
export function startTargetNotifyRuntime(): void {
  const root = globalThis as typeof globalThis & { [KEY]?: State };
  if (root[KEY]) return;
  const state: State = { running: false, ticks: 0 };
  root[KEY] = state;
  const tick = async () => {
    if (state.running) return;
    state.running = true;
    try { await drainTargetNotifications(); if (state.ticks++ % 120 === 0) await cleanTargetNotifyHistory(); }
    catch { console.warn('[weacon-target-notify] notification processing deferred'); }
    finally { state.running = false; }
  };
  void tick();
  state.timer = setInterval(() => void tick(), 5_000);
  state.timer.unref?.();
}
