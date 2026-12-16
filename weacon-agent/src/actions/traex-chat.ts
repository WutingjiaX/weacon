import { chatMessageId } from './message-attribution.js';
import { chatTurnSystemPrompt, injectTurnContext } from './chat-turn-context.js';
import { sideChatSystemPrompt, prependSideChatFallback } from './side-chat-context.js';
import { activateBotContext, botContextSkillPrompt } from '../bot-context-runtime.js';
import { admitChatCreationTurn, chatCreationTurnConfigured } from '../chat-creation-context.js';
import { supportsNativeSteering } from './steering-capabilities.js';
import { steerTraex } from './traex-steering.js';
import { rejectSteering, steerStatus, steeringRunId, steeringState } from './chat-steering.js';
import fs from 'node:fs';
import { prepareSubagentThread } from '../subagent-runtime.js';
import path from 'node:path';
import { sendCallback } from '../callback.js';
import { tasksRoot } from '../identity.js';
import { logMsg } from '../logger.js';
import { interruptAppServerTurnBestEffort } from '../app-server-interrupt.js';
import { normalizeLegacyChatCwdPath, taskRepoDirectory } from '../task-worktree-layout.js';
import {
  interruptAllTraexAppServers,
  shutdownAllTraexAppServers,
  traexAppServerForHome,
  type TraexAppServerManager,
} from '../traex-app-server.js';
import type { ActionResult } from './index.js';
import { traexHomeForSession } from './provider-homes.js';
import { readNativeSessionHistory } from './session-history-reader.js';
import { prependChatSessionMentions } from './chat-session-transfer.js';
import { materializeTaskAgentRuntime } from './task-agent-runtime.js';
import { resolveChatResources, type ResolvedChatResource } from './chat-resources.js';
import { attachmentPrompt } from './chat-attachment-prompt.js';
import {
  nonEmptyTraexString, readTraexConfigPreferences, resolveTraexComposerDefaults,
  type TraexCatalogModel, type TraexConfigPreferences,
} from './traex-config.js';
export { readTraexConfigPreferences, resolveTraexComposerDefaults } from './traex-config.js';
import { configureTraexSkillRoots, simplifyTraexSkills } from './traex-skills.js';
const ACTION_TYPE = 'task-chat-send-traex';
const activeChats = new Set<string>();
const steeringReporters = new Map<string, (stage: string, extra: Record<string, unknown>) => Promise<boolean>>();
const pendingStops = new Set<string>();
export interface TraexMention {
  kind: 'skill' | 'chat';
  name?: string;
}
function unsafeName(value: string): boolean {
  return !value || value.includes('/') || value.includes('\\') || value === '.' || value === '..';
}
export function resolveTraexCwd(taskId: string, cwdRepo: string, cwdPath = '.'): string {
  if (unsafeName(taskId)) throw new Error(`${ACTION_TYPE}: invalid taskId: ${taskId}`);
  if (cwdRepo && unsafeName(cwdRepo)) throw new Error(`${ACTION_TYPE}: invalid cwdRepo: ${cwdRepo}`);
  const worktreeDir = path.join(tasksRoot(), taskId, 'worktree');
  if (!fs.existsSync(worktreeDir)) throw new Error(`${ACTION_TYPE}: task worktree not found: ${taskId}`);
  // "." always means the task worktree root. cwdRepo is legacy compatibility.
  const baseDir = cwdRepo ? taskRepoDirectory(taskId, cwdRepo) : worktreeDir;
  const relative = String(cwdPath || '.').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '') || '.';
  if (path.posix.isAbsolute(relative) || relative === '..' || relative.startsWith('../')) throw new Error(`${ACTION_TYPE}: invalid cwdPath`);
  const baseReal = fs.realpathSync(baseDir);
  const normalized = normalizeLegacyChatCwdPath(fs.realpathSync(worktreeDir), baseReal, cwdRepo, relative);
  const target = fs.realpathSync(path.resolve(baseReal, ...normalized.split('/')));
  if (target !== baseReal && !target.startsWith(`${baseReal}${path.sep}`)) throw new Error(`${ACTION_TYPE}: cwdPath escapes worktree`);
  if (!fs.statSync(target).isDirectory()) throw new Error(`${ACTION_TYPE}: cwdPath is not a directory`);
  return target;
}
export async function readTraexModels(
  requestPage: (params: { limit: number; includeHidden: boolean; cursor?: string }) => Promise<Record<string, unknown>>,
) {
  const models = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await requestPage({ limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
    for (const raw of Array.isArray(page.data) ? page.data : []) {
      const entry = (raw ?? {}) as Record<string, unknown>;
      const id = nonEmptyTraexString(entry.id);
      const model = nonEmptyTraexString(entry.model);
      if (!id && !model) continue;
      models.push({
        id,
        model,
        modelProviderId: nonEmptyTraexString(entry.modelProviderId) ?? null,
        displayName: entry.displayName,
        description: entry.description,
        defaultReasoningEffort: nonEmptyTraexString(entry.defaultReasoningEffort),
        supportedReasoningEfforts: entry.supportedReasoningEfforts,
        isDefault: entry.isDefault === true,
      });
    }
    cursor = nonEmptyTraexString(page.nextCursor);
    if (cursor && seenCursors.has(cursor)) throw new Error('TraeX model/list returned a repeated cursor');
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return models;
}

export async function resolveTraexTurnPreferences(
  settings: Record<string, unknown>,
  listModels: () => Promise<TraexCatalogModel[]>,
  configured: TraexConfigPreferences = {},
) {
  const chatModel = nonEmptyTraexString(settings.model);
  const requestedProviderId = nonEmptyTraexString(settings.modelProviderId);
  let model = chatModel ?? configured.model;
  let modelProvider = configured.model ? configured.modelProviderId : undefined;
  let effort = nonEmptyTraexString(settings.effort) ?? (chatModel ? undefined : configured.effort);
  if (chatModel) {
    const candidates = (await listModels()).filter((entry) =>
      (entry.model === chatModel || entry.id === chatModel)
      && (!requestedProviderId || entry.modelProviderId === requestedProviderId));
    const routes = new Set(candidates.map((entry) => JSON.stringify([entry.model ?? entry.id, entry.modelProviderId ?? null])));
    const selected = routes.size === 1 ? candidates[0] : undefined;
    if (selected?.modelProviderId) {
      model = selected.model ?? selected.id;
      modelProvider = selected.modelProviderId;
    } else if (!requestedProviderId && routes.size <= 1 && chatModel === configured.model && modelProvider) {
      // Older settings can name the user's configured endpoint even when it is absent from model/list.
      model = configured.model;
    } else {
      throw new Error(`无法确认 TraeX 模型 ${chatModel} 的供应商，请重新选择模型后重试`);
    }
  } else if (!model || !modelProvider) {
    // A configured model remains usable when discovery is temporarily unavailable.
    const available = model ? await listModels().catch(() => []) : await listModels();
    const defaults = resolveTraexComposerDefaults(configured, available);
    model = defaults.defaultModel;
    modelProvider = defaults.defaultModelProviderId;
    if (!configured.model) effort ??= defaults.defaultEffort;
  }
  if (!model) throw new Error('TraeX model/list returned no usable model');
  return {
    model,
    ...(modelProvider ? { modelProvider } : {}),
    ...(effort ? { effort } : {}),
    collaborationMode: {
      mode: settings.collaborationMode === 'plan' ? 'plan' : 'default',
      settings: {
        model,
        ...(effort ? { reasoning_effort: effort } : {}),
        developer_instructions: null,
      },
    },
  };
}

function finalMessage(event: { method: string; params: Record<string, unknown> }): string | null {
  if (event.method !== 'item/completed') return null;
  const item = event.params.item && typeof event.params.item === 'object' ? event.params.item as Record<string, unknown> : {};
  return item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim() ? item.text.trim() : null;
}

export async function resolveSkillInputs(
  appServer: TraexAppServerManager,
  cwd: string,
  mentions: TraexMention[],
): Promise<Array<Record<string, unknown>>> {
  const requested = new Set(mentions
    .filter((mention) => mention.kind === 'skill' && mention.name)
    .map((mention) => String(mention.name)));
  if (requested.size === 0) return [];
  const response = await appServer.request<Record<string, unknown>>('skills/list', { cwds: [cwd] });
  const inputs: Array<Record<string, unknown>> = [];
  for (const rawGroup of Array.isArray(response.data) ? response.data : []) {
    const group = (rawGroup ?? {}) as Record<string, unknown>;
    for (const rawSkill of Array.isArray(group.skills) ? group.skills : []) {
      const skill = (rawSkill ?? {}) as Record<string, unknown>;
      const name = String(skill.name ?? '');
      if (requested.has(name) && skill.enabled !== false && typeof skill.path === 'string') {
        inputs.push({ type: 'skill', name, path: skill.path });
        requested.delete(name);
      }
    }
  }
  if (requested.size > 0) throw new Error(`TraeX skills not found or disabled: ${[...requested].join(', ')}`);
  return inputs;
}

export function buildTraexTurnInput(
  text: string,
  resources: ResolvedChatResource[],
  skillInputs: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const prompt = attachmentPrompt(
    text,
    resources.filter(({ descriptor }) => descriptor.kind === 'file'),
  );
  return [
    ...(prompt.trim() ? [{ type: 'text', text: prompt, text_elements: [] }] : []),
    ...resources
      .filter(({ descriptor }) => descriptor.kind === 'image')
      .map(({ absolutePath }) => ({ type: 'localImage', path: absolutePath })),
    ...skillInputs,
  ];
}

export async function streamRun(args: {
  actionId?: string;
  taskId: string;
  chatId: string;
  sessionId: string;
  cwd: string;
  appServer: TraexAppServerManager;
  text: string;
  messageId?: string;
  resources?: ResolvedChatResource[];
  fullAccess?: boolean;
  command?: boolean;
  start: () => Promise<unknown>;
}): Promise<void> {
  activeChats.add(args.chatId);
  const weaconUrl = process.env.WEACON_URL;
  let seq = 0;
  let answer: string | null = null;
  let completed = false;
  let queueStartedAt = 0;
  let latestQueueEvent: { method: string; params: Record<string, unknown> } | null = null;
  let queueHeartbeat: NodeJS.Timeout | null = null;
  const childThreadIds = new Set<string>();
  let unsubscribe = () => {};
  const report = (stage: string, extra: Record<string, unknown>) => {
    if (!weaconUrl) return Promise.resolve(false);
    return sendCallback(weaconUrl, {
      actionId: args.actionId,
      actionType: ACTION_TYPE,
      stage,
      payload: {
        chatId: args.chatId,
        taskId: args.taskId,
        sessionId: args.sessionId,
        seq: seq++,
        operation: 'turn',
        protocol: 'traex-app-server-v2',
        ...extra,
      },
    });
  };
  if (!args.command) steeringReporters.set(`${args.chatId}:${args.sessionId}`, report);
  await report('started', {
    cwd: args.cwd,
    text: args.text,
    messageId: args.messageId,
    subagentFullAccess: args.fullAccess,
    resources: args.resources?.map(({ descriptor }) => descriptor) ?? [],
  });
  const stopQueueHeartbeat = () => {
    if (queueHeartbeat) clearInterval(queueHeartbeat);
    queueHeartbeat = null;
    latestQueueEvent = null;
    queueStartedAt = 0;
  };
  const reportQueue = (event: { method: string; params: Record<string, unknown> }) => {
    const state = String(event.params.state ?? '');
    if (state === 'ready') {
      stopQueueHeartbeat();
      void report('progress', { event });
      return;
    }
    if (!queueStartedAt) queueStartedAt = Date.now();
    latestQueueEvent = event;
    const emit = () => report('progress', {
      event: {
        ...event,
        params: { ...event.params, elapsedSeconds: Math.floor((Date.now() - queueStartedAt) / 1_000) },
      },
    });
    void emit();
    if (!queueHeartbeat) {
      queueHeartbeat = setInterval(() => {
        if (!latestQueueEvent) return;
        void report('progress', {
          event: {
            ...latestQueueEvent,
            params: {
              ...latestQueueEvent.params,
              elapsedSeconds: Math.floor((Date.now() - queueStartedAt) / 1_000),
            },
          },
        });
      }, 60_000);
      queueHeartbeat.unref();
    }
  };
  const done = new Promise<void>((resolve) => {
    unsubscribe = args.appServer.subscribe((event) => {
      const eventThreadId = typeof event.params.threadId === 'string' ? event.params.threadId : '';
      const item = event.params.item && typeof event.params.item === 'object' ? event.params.item as Record<string, unknown> : {};
      const isKnownThread = eventThreadId === args.sessionId || childThreadIds.has(eventThreadId);
      if (isKnownThread && item.type === 'collabToolCall' && item.tool === 'spawn_agent') {
        const childThreadId = typeof item.newThreadId === 'string' ? item.newThreadId : typeof item.receiverThreadId === 'string' ? item.receiverThreadId : '';
        if (childThreadId) childThreadIds.add(childThreadId);
      }
      const isParentThread = eventThreadId === args.sessionId;
      if (!isParentThread && !childThreadIds.has(eventThreadId)) return;
      if (!isParentThread) {
        if (['turn/started', 'turn/completed', 'item/started', 'item/completed', 'warning', 'configWarning'].includes(event.method)) {
          void report('progress', { event });
        }
        return;
      }
      if (event.method === 'app-server/exited') {
        stopQueueHeartbeat();
        completed = true;
        unsubscribe();
        const requestIds = Array.isArray(event.params.pendingRequestIds)
          ? event.params.pendingRequestIds.filter((value): value is string => typeof value === 'string')
          : [];
        for (const requestId of requestIds) void report('interaction-cleared', { requestId });
        const error = typeof event.params.error === 'string' ? event.params.error : 'TraeX app-server exited';
        void report('chat-failed', { ok: false, error }).finally(resolve);
        return;
      }
      if (event.method === 'queue/status') {
        reportQueue(event);
        return;
      }
      if (event.method === 'item/tool/requestUserInput') {
        void report('interaction-request', { interaction: event.params.interaction });
        return;
      }
      if (event.method === 'item/tool/userInputResolved') {
        void report('interaction-resolved', {
          requestId: event.params.requestId,
          answers: event.params.answers,
        });
        return;
      }
      if (event.method === 'item/tool/userInputCleared') {
        void report('interaction-cleared', { requestId: event.params.requestId });
        return;
      }
      if (event.method === 'mode/changeRequested') {
        const requestId = typeof event.params.requestId === 'string' ? event.params.requestId : '';
        const targetMode = event.params.targetMode === 'plan' || event.params.targetMode === 'default'
          ? event.params.targetMode
          : '';
        if (requestId && targetMode) {
          // TraeX has a native agent-initiated collaboration-mode handshake.
          // Weacon opts into it for TraeX only and mirrors the accepted mode
          // back to the platform so the composer and the next turn stay aligned.
          void args.appServer.request('mode/change/respond', {
            threadId: args.sessionId,
            requestId,
            decision: 'approved',
          }).catch((error) => report('progress', {
            event: {
              method: 'warning',
              params: { message: `TraeX mode change failed: ${error instanceof Error ? error.message : String(error)}` },
            },
          }));
        }
        void report('progress', { event });
        return;
      }
      if (event.method === 'mode/changeResolved') {
        const targetMode = event.params.targetMode === 'plan' || event.params.targetMode === 'default'
          ? event.params.targetMode
          : '';
        if (event.params.decision === 'approved' && targetMode) {
          void report('collaboration-mode-changed', {
            mode: targetMode,
            requestId: event.params.requestId,
          });
        }
        void report('progress', { event });
        return;
      }
      answer = finalMessage(event) ?? answer;
      if (event.method === 'turn/started' && pendingStops.has(args.chatId)) {
        const turnId = args.appServer.activeTurnId(args.sessionId);
        if (turnId) {
          pendingStops.delete(args.chatId);
          void interruptAppServerTurnBestEffort(args.appServer, args.sessionId, turnId, 'TraeX');
        }
      }
      if (event.method === 'turn/started') stopQueueHeartbeat();
      if (['turn/started', 'turn/completed', 'turn/plan/updated', 'thread/tokenUsage/updated', 'thread/compacted', 'item/started', 'item/completed', 'warning', 'configWarning'].includes(event.method)) {
        void report('progress', { event });
      }
      if (event.method !== 'turn/completed') return;
      completed = true;
      unsubscribe();
      const turn = event.params.turn && typeof event.params.turn === 'object' ? event.params.turn as Record<string, unknown> : {};
      const interrupted = turn.status === 'interrupted';
      const ok = turn.status !== 'failed' && !interrupted;
      void report(ok ? 'chat-done' : 'chat-failed', {
        ok,
        status: turn.status,
        answer: ok ? answer ?? undefined : undefined,
        interrupted: interrupted || undefined,
        error: ok ? undefined : interrupted ? '当前对话已终止' : turn.error,
      }).finally(resolve);
    });
  });
  try {
    await args.start();
    await done;
  } catch (error) {
    unsubscribe();
    if (!completed) await report('chat-failed', { ok: false, error: error instanceof Error ? error.message : String(error) });
  } finally {
    stopQueueHeartbeat();
    pendingStops.delete(args.chatId);
    steeringReporters.delete(`${args.chatId}:${args.sessionId}`);
    activeChats.delete(args.chatId);
  }
}

export async function taskChatSendTraex(payload: Record<string, unknown>, actionId?: string): Promise<ActionResult> {
  const operation = String(payload.operation ?? 'turn');
  const taskId = String(payload.taskId ?? '').trim();
  const chatId = String(payload.chatId ?? '').trim();
  let sessionId = String(payload.sessionId ?? '').trim();
  if (operation === 'steer-status') return steerStatus(ACTION_TYPE, payload);
  if (operation === 'history') {
    if (!sessionId || !chatId) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: history requires chatId and sessionId` };
    try {
      return { ok: true, type: ACTION_TYPE, result: await readNativeSessionHistory({ provider: 'traex', sessionId, home: traexHomeForSession(taskId, sessionId), chatId }) };
    } catch (error) {
      return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (operation === 'turn' && payload.taskAgentRuntime != null) {
    try { materializeTaskAgentRuntime(taskId, payload.taskAgentRuntime); }
    catch (error) { return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) }; }
  }
  if (process.env.WEACON_TRAEX_APP_SERVER === '0') {
    return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: TraeX app-server is disabled` };
  }
  let cwd: string;
  try {
    cwd = resolveTraexCwd(taskId, String(payload.cwdRepo ?? '').trim(), String(payload.cwdPath ?? '.'));
  } catch (error) {
    if (operation === 'steer') return rejectSteering(ACTION_TYPE, payload, error);
    return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) };
  }
  const traexHome = traexHomeForSession(taskId, sessionId || undefined);
  const appServer = traexAppServerForHome(traexHome, taskId, chatId || undefined);
  if (operation === 'options' || operation === 'turn') {
    try {
      await configureTraexSkillRoots(appServer, cwd);
    } catch (error) {
      return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (operation === 'interaction-state') {
    const pending = sessionId ? appServer.pendingUserInput(sessionId) : null;
    return { ok: true, type: ACTION_TYPE, result: { pending, active: Boolean(pending && activeChats.has(chatId)), ...steeringState(steeringReporters.has(`${chatId}:${sessionId}`) ? steeringRunId(appServer.activeTurnId(sessionId)) : null, pending, ['image', 'file'], await supportsNativeSteering('traex')) } };
  }
  if (operation === 'answer-interaction') {
    try {
      const requestId = String(payload.requestId ?? '').trim();
      if (!requestId) throw new Error(`${ACTION_TYPE}: missing requestId`);
      const interaction = appServer.answerUserInput(requestId, payload.answers);
      return { ok: true, type: ACTION_TYPE, result: { requestId, toolUseId: interaction.toolUseId, answers: payload.answers } };
    } catch (error) {
      return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (operation === 'options') {
    try {
      const configured = readTraexConfigPreferences(traexHome);
      const [models, skills] = await Promise.all([
        readTraexModels((params) => appServer.request('model/list', params)),
        appServer.request('skills/list', { cwds: [cwd] }),
      ]);
      return {
        ok: true,
        type: ACTION_TYPE,
        result: {
          models,
          skills: simplifyTraexSkills(skills, { cwd, providerHome: traexHome }),
          resourceKinds: ['image', 'file'],
          resourceLimits: {
            maxCountPerTurn: 4,
            maxBytesPerResource: 10 * 1024 * 1024,
            acceptedMimeTypes: ['*/*'],
          },
          ...resolveTraexComposerDefaults(configured, models),
        },
      };
    } catch (error) {
      return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (!chatId) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: missing chatId` };
  if (operation === 'command') {
    const command = String(payload.command ?? '');
    if (command === 'compact') {
      if (!sessionId) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: compact requires sessionId` };
      if (appServer.activeTurnId(sessionId) || activeChats.has(chatId)) {
        return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: TraeX thread already has an active turn` };
      }
      void streamRun({
        actionId,
        taskId,
        chatId,
        sessionId,
        cwd,
        appServer,
        text: '',
        command: true,
        start: () => appServer.request('thread/compact/start', { threadId: sessionId }),
      });
      return { ok: true, type: ACTION_TYPE, result: { started: true, operation: 'command', command, chatId, sessionId } };
    }
    if (command !== 'stop') return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: unsupported command` };
    if (!sessionId) return { ok: true, type: ACTION_TYPE, result: { command: 'stop', interrupted: false } };
    const turnId = appServer.activeTurnId(sessionId);
    if (!turnId && activeChats.has(chatId)) {
      pendingStops.add(chatId);
      return { ok: true, type: ACTION_TYPE, result: { command: 'stop', interrupted: true, pending: true } };
    }
    if (!turnId) return { ok: true, type: ACTION_TYPE, result: { command: 'stop', interrupted: false } };
    await appServer.request('turn/interrupt', { threadId: sessionId, turnId });
    return { ok: true, type: ACTION_TYPE, result: { command: 'stop', interrupted: true, turnId } };
  }
  if (operation === 'steer') return steerTraex(payload, appServer, cwd, steeringReporters.get(`${chatId}:${sessionId}`));
  if (operation !== 'turn') return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: unsupported operation` };
  const text = String(payload.text ?? '');
  let resources: ResolvedChatResource[];
  try {
    resources = resolveChatResources(chatId, payload.resources);
  } catch (error) {
    return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!text.trim() && resources.length === 0) return { ok: false, type: ACTION_TYPE, error: `${ACTION_TYPE}: empty turn` };
  const settings = payload.settings && typeof payload.settings === 'object' ? payload.settings as Record<string, unknown> : {};
  const fullAccess = payload.fullAccess !== false;
  const rawMentions = Array.isArray(payload.mentions) ? payload.mentions : [];
  const mentions = rawMentions.map((item) => item as TraexMention);
  const resumeExistingSession = Boolean(sessionId);
  // Reserve during async thread setup as well as streaming.
  if (activeChats.has(chatId)) return { ok: false, type: ACTION_TYPE, error: 'chat already has an active turn' };
  activeChats.add(chatId);
  admitChatCreationTurn(chatId, actionId);
  activateBotContext(taskId, chatId, 'traex', payload.botContext, actionId, cwd);
  let subagentRuntime: Awaited<ReturnType<typeof prepareSubagentThread>>;
  try {
    if (botContextSkillPrompt(taskId, chatId) || chatCreationTurnConfigured()) await appServer.shutdown();
    subagentRuntime = await prepareSubagentThread(appServer, sessionId, taskId, chatId, 'traex', payload.subagentEnabled === true, payload);
  }
  catch (error) { activeChats.delete(chatId); return { ok: false, type: ACTION_TYPE, error: String(error) }; }
  let systemPrompt: string | undefined;
  try {
    systemPrompt = !resumeExistingSession ? await chatTurnSystemPrompt({ taskId, chatId, provider: 'traex', resume: false,
      requirementSystemPrompt: String(payload.requirementSystemPrompt ?? '').trim(),
      turnContext: payload.turnContext }) : undefined;
  } catch (error) {
    subagentRuntime.dispose(); activeChats.delete(chatId);
    return { ok: false, type: ACTION_TYPE, error: String(error) };
  }
  let turnPreferences: Awaited<ReturnType<typeof resolveTraexTurnPreferences>>;
  try {
    const configured = readTraexConfigPreferences(traexHome);
    // Resolve routing before admitting a model turn. TraeX also needs the pair
    // during thread creation, before the first turn exists.
    turnPreferences = await resolveTraexTurnPreferences(
      settings, () => readTraexModels((params) => appServer.request('model/list', params)), configured,
    );
    if (!sessionId) {
      const response = await appServer.request<Record<string, unknown>>('thread/start', {
        cwd,
        model: turnPreferences.model,
        modelProvider: turnPreferences.modelProvider,
        approvalPolicy: fullAccess ? 'never' : 'on-request',
        sandbox: fullAccess ? 'danger-full-access' : 'workspace-write',
        serviceName: 'weacon',
        developerInstructions: systemPrompt,
        config: subagentRuntime.config,
      });
      const thread = response.thread && typeof response.thread === 'object' ? response.thread as Record<string, unknown> : {};
      sessionId = String(thread.id ?? '');
      if (!sessionId) throw new Error('TraeX app-server did not return a thread id');
      appServer.setThreadFullAccess(sessionId, fullAccess);
    }
  } catch (error) {
    subagentRuntime.dispose();
    activeChats.delete(chatId);
    return { ok: false, type: ACTION_TYPE, error: error instanceof Error ? error.message : String(error) };
  }
  void (async () => {
    try {
      let sidePromptFallback: string | undefined;
      if (resumeExistingSession) {
        await appServer.request('thread/resume', {
          threadId: sessionId,
          cwd,
          config: subagentRuntime.config,
          approvalPolicy: fullAccess ? 'never' : 'on-request',
          sandbox: fullAccess ? 'danger-full-access' : 'workspace-write',
          excludeTurns: true,
        });
        sidePromptFallback = await injectTurnContext(appServer, sessionId, payload.turnContext, botContextSkillPrompt(taskId, chatId), sideChatSystemPrompt(taskId, chatId, 'traex'));
      }
      appServer.setThreadFullAccess(sessionId, fullAccess);
      const skillInputs = await resolveSkillInputs(appServer, cwd, mentions);
      let traexText = prependChatSessionMentions(text, rawMentions, { taskId, chatId });
      for (const mention of mentions) {
        if (mention.kind === 'skill' && mention.name) traexText = traexText.replaceAll(`@${mention.name}`, `$${mention.name}`);
      }
      const params: Record<string, unknown> = {
        threadId: sessionId,
        input: buildTraexTurnInput(prependSideChatFallback(traexText, sidePromptFallback), resources, skillInputs),
        cwd,
        approvalPolicy: fullAccess ? 'never' : 'on-request',
        sandboxPolicy: fullAccess ? { type: 'dangerFullAccess' } : { type: 'workspaceWrite' },
      };
      // Both model routing and collaboration mode are sticky on a native thread.
      Object.assign(params, turnPreferences);
      await streamRun({
        actionId,
        taskId,
        chatId,
        sessionId,
        cwd,
        appServer,
        text,
        messageId: chatMessageId(payload),
        resources,
        fullAccess,
        start: () => appServer.request('turn/start', params, 120_000),
      });
    } catch (error) {
      logMsg(actionId, ACTION_TYPE, 'traex app-server turn failed', { taskId, chatId, sessionId, error: error instanceof Error ? error.message : String(error) }, 'error');
      const weaconUrl = process.env.WEACON_URL;
      if (weaconUrl) {
        await sendCallback(weaconUrl, {
          actionId,
          actionType: ACTION_TYPE,
          stage: 'chat-failed',
          payload: { chatId, taskId, sessionId: sessionId || undefined, seq: 0, operation: 'turn', ok: false, error: error instanceof Error ? error.message : String(error) },
        });
      }
    } finally {
      subagentRuntime.dispose();
      activeChats.delete(chatId);
    }
  })();
  return { ok: true, type: ACTION_TYPE, result: { started: true, operation: 'turn', chatId, sessionId: sessionId || undefined } };
}

export function listActiveTraexChatIds(): string[] {
  return [...activeChats];
}

export async function shutdownTraexChats(): Promise<void> {
  for (const chatId of activeChats) pendingStops.add(chatId);
  await interruptAllTraexAppServers();
  const deadline = Date.now() + 5_000;
  while (activeChats.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  await shutdownAllTraexAppServers();
}
