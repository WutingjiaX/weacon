import { assertTemporaryChatActive, temporaryChatIsActive, temporaryProviderHome } from './temporary-chat.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { parseDocument } from 'yaml';
import { sendCallback } from '../callback.js';
import { taskContextEnv, revokeTaskContext } from '../task-context.js';
import { chatTurnSystemPrompt } from './chat-turn-context.js';
import { resolvePiCwd } from './pi-chat.js';
import { resolveChatResources } from './chat-resources.js';
import { materializeTaskAgentRuntime } from './task-agent-runtime.js';
import { chatMessageId } from './message-attribution.js';
import { tasksRoot } from '../identity.js';
import { prependChatSessionMentions } from './chat-session-transfer.js';
import { createSubagentContext } from '../subagent-runtime.js';
import { activateBotContext } from '../bot-context-runtime.js';
import { admitChatCreationTurn } from '../chat-creation-context.js';
import { dshHome, globalDshHome, dshMetadata, atomicJson, dshEnvironment, readDshConfig, writeDshPatch, selectDshModel, DSH_RESOURCE_LIMITS } from '../dsh/config.js';
import { dshOptions, readOnlyLaunch, dshSkillDirs } from '../dsh/options.js';
import { dshPlatformEvent, dshReasoningEvent, historyFromDsh } from '../dsh/events.js';
import { dshRuntime, launchDsh, queryDsh } from '../dsh/runtime.js';
import { DSH_ACTION, safeId, record, type Row, type NativeEvent } from '../dsh/types.js';
import type { ActionResult } from './index.js';

interface Active {
  taskId: string; sessionId: string; actionId: string; runId: string; interrupted: boolean;
  interactions: Map<string, Row>;
  runtime?: ReturnType<typeof launchDsh>; pending?: Row; report?: (stage: string, extra: Row) => Promise<boolean>; finished?: Promise<void>;
}
const active = new Map<string, Active>();
function receipts(taskId: string, chatId: string): Row[] {
  const dir = path.join(dshMetadata(taskId, chatId), 'receipts');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((file) => file.endsWith('.json')).map((file) => record(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))));
}
function redact(error: unknown, env: NodeJS.ProcessEnv): string {
  let message = error instanceof Error ? error.message : String(error);
  const publicEnv = new Set(['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'SSH_AUTH_SOCK']);
  for (const [key, value] of Object.entries(env)) if (!publicEnv.has(key) && value) message = message.split(value).join('[redacted]');
  try {
    const document = parseDocument(fs.readFileSync(path.join(globalDshHome(), '.credentials.yaml'), 'utf8'));
    if (document.errors.length || document.warnings.length) throw new Error('invalid credential document');
    for (const value of Object.values(record(record(document.toJS()).refs))) if (typeof value === 'string' && value) message = message.split(value).join('[redacted]');
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') message = 'dsh 执行失败：凭据或运行环境配置不可读，请检查开发机配置';
  }
  return message.slice(0, 4000);
}
function result(value: Row): ActionResult { return { ok: true, type: DSH_ACTION, result: value }; }
export async function taskChatSendDsh(payload: Row, requestedActionId?: string): Promise<ActionResult> {
  try {
    if (payload.operation === 'credentials-update') {
      const updates = record(payload.updates);
      if (Object.entries(updates).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.length > 32_768)) throw new Error('invalid dsh credential update');
      return result(await queryDsh({ ...readOnlyLaunch('credentials', process.cwd(), globalDshHome()), updates }, dshEnvironment([])));
    }
    const taskId = safeId(payload.taskId, 'Task');
    const chatId = safeId(payload.chatId, 'Chat');
    const sessionId = typeof payload.sessionId === 'string' && payload.sessionId ? safeId(payload.sessionId, 'session') : '';
    const operation = String(payload.operation ?? 'turn');
    const home = dshHome(taskId, chatId);
    const running = active.get(chatId);
    if (running && (running.taskId !== taskId || (sessionId && running.sessionId !== sessionId))) throw new Error('dsh Chat scope mismatch');
    if (operation === 'interaction-state') return result({ active: Boolean(running), turnActive: Boolean(running),
      phase: running?.pending ? 'awaiting-user' : running ? 'responding' : 'idle', pending: running?.pending ?? null,
      steering: { supported: false, canSteer: false, runId: running?.runId } });
    if (operation === 'answer-interaction') {
      const pending = running?.interactions.get(String(payload.requestId));
      if (!running?.runtime || !pending) throw new Error('dsh 交互已失效');
      let answer: Row;
      if (pending.kind === 'approval') {
        if (!['allowed-once', 'rejected', 'cancelled'].includes(String(payload.decision))) throw new Error('invalid dsh approval decision');
        answer = { outcome: payload.decision };
      } else {
        const answers = record(payload.answers);
        const questions = Array.isArray(pending.nativeQuestions) ? pending.nativeQuestions.map(record) : [];
        answer = { answers: questions.map((question) => {
          const id = String(question.id);
          const raw = answers[id];
          if (typeof raw !== 'string' && !Array.isArray(raw)) throw new Error('缺少 dsh 问题回答');
          const values = (Array.isArray(raw) ? raw : [raw]).map(String).filter(Boolean);
          const choices = (Array.isArray(question.options) ? question.options : []).map(option => String(record(option).label));
          const selected = values.filter(value => choices.includes(value));
          const custom = values.filter(value => !choices.includes(value)).join('\n');
          if (!selected.length && !custom) throw new Error('缺少 dsh 问题回答');
          if (question.multiSelect !== true && selected.length + (custom ? 1 : 0) > 1) throw new Error('dsh 问题只允许一个答案');
          return { id, selected, ...(custom ? { custom } : {}) };
        }) };
      }
      await new Promise<void>((resolve, reject) => running.runtime!.child.send({ type: 'answer', requestId: pending.requestId, answer },
        (error) => error ? reject(error) : resolve()));
      if (running.interrupted || active.get(chatId) !== running || running.interactions.get(String(payload.requestId)) !== pending) throw new Error('dsh 交互已失效');
      running.interactions.delete(String(payload.requestId));
      running.pending = running.interactions.values().next().value;
      void running.report?.('interaction-resolved', { requestId: pending.requestId, answers: payload.answers });
      return result({ answered: true });
    }
    if (operation === 'command' && payload.command === 'stop') {
      if (running) { running.interrupted = true; running.runtime?.stop(); }
      return result({ interrupted: Boolean(running) });
    }
    if (operation === 'steer' || operation === 'steer-status') throw new Error('dsh 暂不支持运行中直接插入');
    dshRuntime();
    if (operation === 'history') {
      if (!sessionId) throw new Error('dsh history requires sessionId');
      const data = await queryDsh(readOnlyLaunch('history', home, home, sessionId), dshEnvironment([]));
      return result(historyFromDsh(data.events as NativeEvent[], chatId, taskId, sessionId, receipts(taskId, chatId)));
    }
    const cwd = resolvePiCwd(taskId, String(payload.cwdRepo ?? ''), String(payload.cwdPath ?? '.'));
    if (operation === 'options') {
      const options = await dshOptions(taskId, cwd);
      return result({ ...options, models: options.models.map(({ model: _nativeModel, ...entry }) => entry) });
    }
    const compact = operation === 'command' && payload.command === 'compact';
    if (operation !== 'turn' && !compact) throw new Error('unsupported dsh operation');
    if (!sessionId) throw new Error('dsh requires a reserved sessionId');
    const actionId = safeId(requestedActionId || crypto.randomUUID(), 'action');
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify([sessionId, payload.text, payload.resume, payload.settings, payload.resources, payload.mentions, payload.fullAccess, compact])).digest('hex');
    const meta = dshMetadata(taskId, chatId);
    const receiptFile = path.join(meta, 'receipts', `${actionId}.json`);
    if (fs.existsSync(receiptFile)) {
      const saved = record(JSON.parse(fs.readFileSync(receiptFile, 'utf8')));
      if (saved.payloadHash !== payloadHash) throw new Error('dsh actionId already used for different content');
      return result({ started: true, duplicate: true, chatId, sessionId, receipt: saved });
    }
    if (running) throw new Error('dsh Chat already has an active turn');
    const turn: Active = { taskId, sessionId, actionId, runId: crypto.randomUUID(), interrupted: false, interactions: new Map() };
    active.set(chatId, turn);
    try {
      materializeTaskAgentRuntime(taskId, payload.taskAgentRuntime);
      atomicJson(receiptFile, { actionId, sessionId, payloadHash, status: 'preparing', messageId: payload.messageId });
      atomicJson(path.join(temporaryProviderHome(taskId, 'dsh-metadata') ?? path.join(tasksRoot(), taskId, 'sessions', 'dsh'), 'native-index', `${sessionId}.json`), { chatId });
    } catch (error) { active.delete(chatId); throw error; }
    if (!compact) admitChatCreationTurn(chatId, actionId);
    turn.finished = runTurn(payload, turn, chatId, cwd, home, receiptFile, compact).catch(() => {
      console.warn('[weacon-agent] dsh terminal persistence failed; inspect native session and action receipt before retrying');
    });
    return result({ started: true, chatId, sessionId });
  } catch (error) { return { ok: false, type: DSH_ACTION, error: error instanceof Error ? error.message : String(error) }; }
}
async function runTurn(payload: Row, turn: Active, chatId: string, cwd: string, home: string, receiptFile: string, compact: boolean): Promise<void> {
  const { taskId, sessionId, actionId } = turn;
  let subagentContext: ReturnType<typeof createSubagentContext> | null = null;
  let context: NodeJS.ProcessEnv = {};
  let env = dshEnvironment([]);
  let controlDir: string | undefined;
  let seq = 0;
  let modeState: Row = {};
  let modeReports = Promise.resolve();
  const report = (stage: string, extra: Row) => process.env.WEACON_URL ? sendCallback(process.env.WEACON_URL, {
    actionId, actionType: DSH_ACTION, stage, payload: { taskId, chatId, sessionId, seq: seq++, protocol: 'dsh-sdk-v1',
      ...(compact ? { operation: 'command', command: 'compact' } : {}), ...modeState, ...extra },
  }) : Promise.resolve(false);
  turn.report = report;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const pending of turn.interactions.values()) void report('interaction-cleared', { requestId: pending.requestId });
    turn.interactions.clear(); turn.pending = undefined;
    if (controlDir) fs.rmSync(controlDir, { recursive: true, force: true });
    if (active.get(chatId) === turn) active.delete(chatId);
    if (context.WEACON_TASK_CONTEXT_TOKEN) revokeTaskContext(context.WEACON_TASK_CONTEXT_TOKEN);
    subagentContext?.dispose();
  };
  try {
    if (!process.env.WEACON_AGENT_LOCAL_URL) throw new Error('Weacon 本机上下文不可用，请重启 Agent');
    activateBotContext(taskId, chatId, 'dsh', payload.botContext, actionId, cwd);
    subagentContext = payload.subagentEnabled === true ? createSubagentContext(taskId, chatId, 'dsh', payload) : null;
    context = subagentContext?.env ?? taskContextEnv(taskId, 'dsh', chatId, true);
    controlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-dsh-'));
    const controlSocket = path.join(controlDir, 'control.sock');
    const rows = readDshConfig();
    env = dshEnvironment(rows, context);
    const options = await dshOptions(taskId, cwd, rows);
    assertTemporaryChatActive();
    if (turn.interrupted) throw new Error('dsh stopped during preparation');
    const settings = record(payload.settings);
    const model = selectDshModel(options.models, typeof settings.model === 'string' ? settings.model : undefined);
    const resources = resolveChatResources(chatId, payload.resources);
    if (resources.length > DSH_RESOURCE_LIMITS.maxCountPerTurn) throw new Error('dsh 每轮最多 4 张图片');
    for (const item of resources) {
      if (!model.input.includes('image') || !DSH_RESOURCE_LIMITS.acceptedMimeTypes.includes(item.descriptor.mimeType)
        || fs.statSync(item.absolutePath).size > DSH_RESOURCE_LIMITS.maxBytesPerResource) throw new Error('所选 dsh 模型不支持该图片或图片过大');
    }
    let text = prependChatSessionMentions(String(payload.text ?? ''), payload.mentions, { taskId, chatId });
    const selectedSkills = (Array.isArray(payload.mentions) ? payload.mentions : []).map(record).filter((mention) => mention.kind === 'skill');
    for (const skill of selectedSkills) {
      if (!options.skills.some((item) => item.name === skill.name)) throw new Error('dsh Skill 已不可用');
      text = `/${String(skill.name)}\n${text}`;
    }
    if (!compact && !text.trim() && !resources.length) throw new Error('empty dsh prompt');
    const prompt = await chatTurnSystemPrompt({ taskId, chatId, provider: 'dsh', sessionId, providerHome: home,
      resume: payload.resume === true, requirementSystemPrompt: typeof payload.requirementSystemPrompt === 'string' ? payload.requirementSystemPrompt : undefined,
      turnContext: payload.turnContext });
    const patch = writeDshPatch(taskId, chatId, rows, prompt ?? '', dshSkillDirs(taskId), { socketPath: controlSocket, sessionId,
      runtimeRoot: dshRuntime().root, clientMessageId: chatMessageId(payload) }, subagentContext?.server);
    assertTemporaryChatActive();
    if (turn.interrupted) throw new Error('dsh stopped during preparation');
    const content = [{ type: 'text', text }, ...resources.map(({ absolutePath, descriptor }) => ({ type: 'image', data: fs.readFileSync(absolutePath).toString('base64'), mimeType: descriptor.mimeType }))];
    let receipt: Row = { ...record(JSON.parse(fs.readFileSync(receiptFile, 'utf8'))), actionId, sessionId, status: 'submitted', messageId: payload.messageId, resources: resources.map((item) => item.descriptor) };
    atomicJson(receiptFile, receipt);
    await report('started', { text: String(payload.text ?? ''), cwd, resources: receipt.resources, messageId: payload.messageId, runId: turn.runId, subagentFullAccess: payload.fullAccess !== false });
    assertTemporaryChatActive();
    if (turn.interrupted) throw new Error('dsh stopped during preparation');
    turn.runtime = launchDsh({ ...readOnlyLaunch('turn', cwd, home, sessionId), resume: payload.resume === true, patch,
      provider: model.provider, model: model.model, effort: typeof settings.effort === 'string' ? settings.effort : undefined,
      content, permission: payload.fullAccess === false ? 'workspace-write' : 'danger-full-access',
      plan: settings.collaborationMode === 'plan', interactive: payload.turnOrigin !== 'scheduled', controlSocket, ...(compact ? { command: '/compact' } : {}) }, env, (type, data) => {
      if (type === 'event') {
        if (!compact && data.type === 'plan/mode' && typeof record(data.data).active === 'boolean') {
          const mode = record(data.data).active ? 'plan' : 'default';
          const snapshot = { nativeMode: mode, modeRevision: settings.dshPlanRevision ?? '', modeSeq: data.seq };
          modeState = snapshot;
          modeReports = modeReports.then(async () => { await report('collaboration-mode-changed', { ...snapshot, mode }); });
        }
        const reasoning = dshReasoningEvent(data as NativeEvent);
        if (reasoning) void report('progress', { event: reasoning });
        const event = dshPlatformEvent(data as NativeEvent);
        if (event) void report('progress', { event });
      }
      if (type === 'accepted' && temporaryChatIsActive()) { receipt = { ...receipt, ...data, status: 'accepted' }; atomicJson(receiptFile, receipt); }
      if (type === 'command-progress') void report('progress', data);
      if (type === 'interaction') {
        const questions = Array.isArray(data.questions) ? data.questions.map(record) : [];
        const pending = { type: 'ask-user-question', kind: data.kind, requestId: data.requestId, toolUseId: data.requestId,
          taskId, chatId, sessionId, nativeQuestions: questions,
          questions: questions.map((question) => ({ id: question.id, answerKey: question.id, header: String(question.header ?? question.id), question: String(question.question ?? question.prompt ?? ''),
            multiSelect: question.multiSelect === true, options: Array.isArray(question.options) ? question.options : [], detail: question.detail })),
          ...(data.kind === 'approval' ? { toolName: data.toolName, reason: data.reason } : {}) };
        turn.interactions.set(String(data.requestId), pending);
        turn.pending = turn.interactions.values().next().value;
        void report('interaction-request', { interaction: pending });
      }
      if (type === 'interaction-cancelled') {
        turn.interactions.delete(String(data.requestId)); turn.pending = turn.interactions.values().next().value;
        void report('interaction-cleared', { requestId: data.requestId });
      }
    });
    const outcome = await turn.runtime.done;
    await modeReports;
    const completed = !turn.interrupted && record(outcome.reason).kind === 'completed';
    receipt = { ...receipt, status: completed ? 'completed' : 'failed', interrupted: turn.interrupted };
    if (temporaryChatIsActive()) atomicJson(receiptFile, receipt);
    // The terminal callback may immediately dispatch the next queued turn.
    // Release only after native exit/durability, but before publishing terminal.
    release();
    await report(completed ? 'chat-done' : 'chat-failed', completed ? { answer: String(outcome.answer ?? ''), sessionExists: true } : { sessionExists: true, interrupted: turn.interrupted, error: turn.interrupted ? '用户已终止' : 'dsh 轮次未正常完成' });
  } catch (error) {
    await modeReports;
    let sessionExists: boolean | undefined;
    try { sessionExists = (await queryDsh(readOnlyLaunch('stat', cwd, home, sessionId), env)).exists as boolean; } catch { /* do not mistake corruption for absence */ }
    if (temporaryChatIsActive()) atomicJson(receiptFile, { ...record(JSON.parse(fs.readFileSync(receiptFile, 'utf8'))), status: 'failed', interrupted: turn.interrupted, error: redact(error, env) });
    release();
    await report('chat-failed', { sessionExists, interrupted: turn.interrupted, error: redact(error, env) });
  } finally {
    release();
  }
}
export function listActiveDshChatIds(): string[] { return [...active.keys()]; }
export async function stopDshTurns(taskId?: string, chatId?: string): Promise<void> {
  const turns = [...active.entries()].filter(([id, turn]) => (!taskId || turn.taskId === taskId) && (!chatId || id === chatId)).map(([, turn]) => turn);
  for (const turn of turns) { turn.interrupted = true; turn.runtime?.stop(); }
  await Promise.allSettled(turns.map((turn) => turn.finished));
}
