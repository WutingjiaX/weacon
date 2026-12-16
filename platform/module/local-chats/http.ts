import 'server-only';
import { NextResponse } from 'next/server';
import { getAgent } from '../agents/registry';
import { authenticateBoundAgent } from '../devbox/keys';
import { queryOneWeaconRow } from '../rds';
import { localAgentActivationsSchemaAvailable, localChatsSchemaAvailable } from '../rds/schema';
import { upsertLocalChat } from './index';
import { identityKey, LocalChatError, parseLocalChatEvent, LOCAL_CHAT_EVENT_PROVIDERS, LOCAL_CHAT_PROVIDERS } from './protocol';
import type { LocalAgentIdentity } from './store';

export async function authenticateLocalAgent(req: Request, agentId: string): Promise<LocalAgentIdentity> {
  const bindingKey = req.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? '';
  const agent = agentId ? await getAgent(agentId) : null;
  if (!agent || !bindingKey) throw new LocalChatError('invalid agent credential', 401, 'LOCAL_CHAT_UNAUTHORIZED');
  const auth = await authenticateBoundAgent(bindingKey, agentId, agent.device_type);
  const active = await queryOneWeaconRow<{ key_value: string }>(
    'SELECT key_value FROM weacon_devbox_keys WHERE agent_id = ? AND consumed_at IS NOT NULL ORDER BY consumed_at DESC, id DESC LIMIT 1', [agentId],
  );
  if (!auth.ok || !auth.ownerSsoId || auth.ownerSsoId !== agent.owner_sso_id || active?.key_value !== bindingKey) {
    throw new LocalChatError('agent binding changed; reconnect before uploading', 401, 'LOCAL_CHAT_BINDING_CHANGED');
  }
  return { agentId, ownerSsoId: auth.ownerSsoId, bindingGeneration: identityKey(bindingKey), bindingKey };
}

export function localChatHttpError(error: unknown) {
  if (error instanceof LocalChatError) return NextResponse.json({ ok: false, error: error.message, code: error.code }, { status: error.status });
  // Never expose SQL, credentials or incoming query text through exception strings.
  console.warn('[local-chats] request failed', error instanceof Error ? error.name : 'unknown');
  return NextResponse.json({ ok: false, error: '本地对话服务暂不可用', code: 'LOCAL_CHAT_UNAVAILABLE' }, { status: 503 });
}

export async function postLocalChatEvent(req: Request) {
  try {
    const raw = await readBoundedBody(req);
    let body: unknown;
    try { body = JSON.parse(raw); } catch { throw new LocalChatError('invalid JSON'); }
    const event = parseLocalChatEvent(body, LOCAL_CHAT_EVENT_PROVIDERS);
    const identity = await authenticateLocalAgent(req, event.agentId);
    const localPromptRelayReady = Boolean(event.completion) && (event.provider === 'dsh' || event.provider === 'antigravity')
      && req.headers.get('x-weacon-local-prompt-relay') === '1';
    return NextResponse.json({ ok: true, ...await upsertLocalChat(event, identity, localPromptRelayReady) });
  } catch (error) { return localChatHttpError(error); }
}

export async function readBoundedBody(req: Request, maxBytes = 32_768): Promise<string> {
  const reader = req.body?.getReader();
  if (!reader) throw new LocalChatError('missing event');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new LocalChatError('event exceeds size limit', 413);
      }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

export async function localChatStatus(req: Request) {
  try {
    const agentId = new URL(req.url).searchParams.get('agentId') ?? '';
    const identity = await authenticateLocalAgent(req, agentId);
    if (!await localChatsSchemaAvailable()) throw new LocalChatError('本地对话需要升级平台数据库', 409, 'LOCAL_CHAT_SCHEMA_REQUIRED');
    return NextResponse.json({ ok: true, protocolVersion: 1, supportedProviders: LOCAL_CHAT_PROVIDERS,
      completionNotifications: 1, ...(await localAgentActivationsSchemaAvailable() ? { localAgentActivations: 1 } : {}),
      ...(await (await import('../desktop/launches')).desktopTerminalEnabled() ? { desktopTerminal: 1 } : {}),
      agentId, ownerSsoId: identity.ownerSsoId });
  } catch (error) { return localChatHttpError(error); }
}
