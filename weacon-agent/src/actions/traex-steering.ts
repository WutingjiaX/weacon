import { deliverSteering, steeringRunId, checkSteeringTarget, SteeringRejected } from './chat-steering.js';
import type { TraexAppServerManager } from '../traex-app-server.js';
import { buildTraexTurnInput, resolveSkillInputs, type TraexMention } from './traex-chat.js';
import { resolveChatResources } from './chat-resources.js';
import { prependChatSessionMentions } from './chat-session-transfer.js';

export function steerTraex(payload: Record<string, unknown>, appServer: TraexAppServerManager, cwd: string, report?: (stage: string, extra: Record<string, unknown>) => Promise<boolean>) {
  const ACTION_TYPE = 'task-chat-send-traex';
  const taskId = String(payload.taskId ?? '');
  const chatId = String(payload.chatId ?? '');
  const sessionId = String(payload.sessionId ?? '');

  const nativeTurnId = appServer.activeTurnId(sessionId);
  let resources: ReturnType<typeof resolveChatResources> = [];
  return deliverSteering(ACTION_TYPE, payload, async () => {
    checkSteeringTarget(payload.expectedRunId, Boolean(report) ? steeringRunId(nativeTurnId) : null, appServer.pendingUserInput(sessionId));
    const text = String(payload.text ?? '');
    if (/^\s*\//.test(text)) throw new SteeringRejected('UNSUPPORTED_COMMAND');
    const rawMentions = Array.isArray(payload.mentions) ? payload.mentions : [];
    const mentions = rawMentions as TraexMention[];
    let input;
    try {
      resources = resolveChatResources(chatId, payload.resources);
      const skillInputs = await resolveSkillInputs(appServer, cwd, mentions);
      let prompt = prependChatSessionMentions(text, rawMentions, { taskId, chatId });
      for (const mention of mentions) if (mention.kind === 'skill' && mention.name) prompt = prompt.replaceAll(`@${mention.name}`, `$${mention.name}`);
      input = buildTraexTurnInput(prompt, resources, skillInputs);
      if (!input.length) throw new Error('EMPTY_MESSAGE');
    } catch (error) { throw new SteeringRejected(String(error)); }
    checkSteeringTarget(payload.expectedRunId, Boolean(report) ? steeringRunId(appServer.activeTurnId(sessionId)) : null, appServer.pendingUserInput(sessionId));
    await appServer.request('turn/steer', { threadId: sessionId, expectedTurnId: nativeTurnId, input }, 30_000);
    return { nativeTurnId: nativeTurnId ?? undefined };
  }, (delivery) => { return report?.('message-accepted', { ...delivery, text: payload.text, resources: resources.map((resource) => resource.descriptor), mentions: payload.mentions }); });
}
