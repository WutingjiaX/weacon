import 'server-only';
import type { SessionIdentity } from '../auth';
import type { MessageOriginReference } from './chat-message-origin';
import type { OrchestratorChatGrant } from '../team-digital-employees/orchestrator-access';

export interface ChatRequestAuthorization {
  origin?: MessageOriginReference;
  canAuthorizeOwnerTurn?: boolean;
  orchestrator?: OrchestratorChatGrant;
}
interface InternalIdentity extends ChatRequestAuthorization { identity: SessionIdentity; source: 'cli' }
const identities = new WeakMap<Request, InternalIdentity>();

/** In-process delegation only. No HTTP header or caller-supplied actor is trusted. */
export function chatRequestIdentity<T extends SessionIdentity | null | Promise<SessionIdentity | null>>(
  request: Request, browserIdentity: () => T,
): SessionIdentity | T {
  return identities.get(request)?.identity ?? browserIdentity();
}

export function chatRequestSource(request: Request): 'web' | 'cli' {
  return identities.get(request)?.source ?? 'web';
}

export function chatRequestOrigin(request: Request): MessageOriginReference | undefined {
  return identities.get(request)?.origin;
}

export function chatRequestCanAuthorizeOwnerTurn(request: Request): boolean {
  return identities.get(request)?.canAuthorizeOwnerTurn === true;
}

export async function chatRequestOrchestrator(request: Request, chatId: string) {
  const grant = identities.get(request)?.orchestrator;
  if (!grant) return;
  const { validateOrchestratorChatGrant } = await import('../team-digital-employees/orchestrator-access');
  const { chat, task } = await validateOrchestratorChatGrant(grant, chatId);
  return { grant, chat: { ...chat, viewer_access: 'owner' as const }, task };
}

export async function withChatRequestIdentity<T>(request: Request, identity: SessionIdentity, work: () => Promise<T>,
  authorization?: ChatRequestAuthorization): Promise<T> {
  identities.set(request, { identity, source: 'cli', ...authorization });
  try { return await work(); }
  finally { identities.delete(request); }
}
