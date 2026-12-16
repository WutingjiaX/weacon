import 'server-only';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { currentTeamIdentity } from '../teams/http';
import { UserAgentConfigError } from '../user-agent-configs/registry';
import { BotConfigError } from '../user-bots/config-errors';
import { listConfigSummaries, operateAgentConfig } from './service';
import type { ConfigOwner } from './store';
import { positiveConfigId } from './version';

export async function readAgentConfigBody(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 400 * 1024 * 1024) { await reader.cancel(); throw new UserAgentConfigError('请求内容过大', 413, 'PAYLOAD_TOO_LARGE'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  // Next.js can expose a body stream even when a DELETE request has no payload.
  if (size === 0) return {};
  try {
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch { throw new UserAgentConfigError('请求必须是有效 JSON object'); }
}
export function agentConfigFailure(error: unknown) {
  const known = error instanceof UserAgentConfigError || error instanceof BotConfigError;
  return NextResponse.json({ ok: false, error: known ? error.message : 'Agent 配置操作失败',
    code: error instanceof UserAgentConfigError ? error.code : known ? 'BOT_CONFIG_ERROR' : 'INTERNAL_ERROR' }, { status: known ? error.status : 500 });
}
export async function agentConfigChatsHttp(id: string, teamId?: string, includeActivations = false) {
  const actor = await currentTeamIdentity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const owner: ConfigOwner = teamId === undefined
      ? { type: 'personal' }
      : { type: 'team', teamId: positiveConfigId(Number(teamId), 'teamId') };
    const { listAgentConversationItems } = await import('../tasks/list-agent-chats');
    return NextResponse.json({ ok: true, chats: await listAgentConversationItems(actor, owner, positiveConfigId(Number(id)), includeActivations) });
  } catch (error) { return agentConfigFailure(error); }
}
export async function teamAgentHttp(request: Request, params: { teamId: string; configId?: string }, operation: string) {
  const actor = await currentTeamIdentity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = request.method === 'GET' ? {} : await readAgentConfigBody(request);
    const teamId = positiveConfigId(Number(params.teamId), 'teamId');
    if (operation === 'list' && request.method === 'GET' && new URL(request.url).searchParams.get('view') === 'summary') {
      return NextResponse.json({ ok: true, agents: await listConfigSummaries(actor, { type: 'team', teamId }) });
    }
    const input = { ...body, operation, scope: 'team', teamId,
      ...(params.configId ? { id: positiveConfigId(Number(params.configId)) } : {}),
      ...(['create', 'import-from-personal'].includes(operation) && !body.requestId ? { requestId: randomUUID() } : {}) };
    return NextResponse.json(await operateAgentConfig(actor, input));
  } catch (error) { return agentConfigFailure(error); }
}
