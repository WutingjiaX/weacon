import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { AcpClient, agyCommand, agyEnvironment, antigravitySystemPrompt, row, type Row } from '../antigravity/acp.js';
import { assertAntigravityChatNotDeleting } from '../antigravity/chat-deletion.js';
import { AntigravityEvents, configModels, type AgModel } from '../antigravity/events.js';
import { tasksRoot } from '../identity.js';
import { sendCallback } from '../callback.js';
import { taskContextEnv, revokeTaskContext } from '../task-context.js';
import { admitChatCreationTurn } from '../chat-creation-context.js';
import { resolvePiCwd } from './pi-chat.js';
import { resolveChatResources } from './chat-resources.js';
import { materializeTaskAgentRuntime, taskAgentSkillRoot } from './task-agent-runtime.js';
import { chatTurnSystemPrompt } from './chat-turn-context.js';
import { chatMessageId } from './message-attribution.js';
import { supplementalSkills } from '../antigravity/skills.js';
import { resolveSkillOrigin } from './skill-origin.js';
import { prependChatSessionMentions } from './chat-session-transfer.js';
import type { ActionResult } from './index.js';

const ACTION = 'task-chat-send-antigravity';
const execute = promisify(execFile);
interface Pending { interaction: Row; schema: Row; resolve(result: Row): void }
interface Active {
  taskId: string; chatId: string; sessionId: string; actionId: string; interrupted: boolean;
  client?: AcpClient; pending: Map<string, Pending>; finished?: Promise<void>;
}
const active = new Map<string, Active>();
function id(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) throw new Error(`invalid Antigravity ${name}`);
  return value;
}
function root(taskId: string, chatId: string, base = tasksRoot()): string {
  return path.join(base, id(taskId, 'taskId'), 'sessions', 'antigravity', id(chatId, 'chatId'));
}
export function antigravityReferenceHistoryDirectory(taskId: string, chatId: string): string {
  assertAntigravityChatNotDeleting(taskId, chatId);
  return root(taskId, chatId, fs.realpathSync(tasksRoot()));
}
function metadata(taskId: string, chatId: string): Row {
  try { return row(JSON.parse(fs.readFileSync(path.join(root(taskId, chatId), 'session.json'), 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
}
function save(taskId: string, chatId: string, value: Row): void {
  const dir = root(taskId, chatId); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `${randomUUID()}.tmp`);
  try { fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(temp, path.join(dir, 'session.json')); }
  finally { fs.rmSync(temp, { force: true }); }
}
function project(taskId: string, chatId: string, event: Row): void {
  const dir = root(taskId, chatId); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
}
function turnEvent(turn: Active, seq: number, stage: string, extra: Row) {
  const { taskId, chatId, sessionId, actionId } = turn;
  return { action_id: actionId, type: stage, created_at: new Date().toISOString(),
    payload: { taskId, chatId, sessionId: sessionId || undefined, seq, protocol: 'acp-v1', ...extra } };
}
function projection(taskId: string, chatId: string, sessionId: string): Row[] {
  if (sessionId && metadata(taskId, chatId).sessionId !== sessionId) throw new Error('Antigravity session does not belong to this Chat');
  try {
    const events = fs.readFileSync(path.join(root(taskId, chatId), 'events.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try { return [row(JSON.parse(line))]; } catch { return []; }
    });
    const pending = new Map<string, Row>();
    const replaced = new Set<Row>();
    for (const event of events) {
      if (typeof event.action_id !== 'string' || !event.action_id) continue;
      if (event.type === 'input-received') pending.set(event.action_id, event);
      else if (event.type === 'started') {
        const receipt = pending.get(event.action_id);
        if (receipt) replaced.add(receipt);
        pending.delete(event.action_id);
      } else if (event.type === 'chat-done' || event.type === 'chat-failed') pending.delete(event.action_id);
    }
    return events.flatMap(event => event.type !== 'input-received' ? [event]
      : replaced.has(event) ? [] : [{ ...event, type: 'started' }]);
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

export async function probeAntigravity(): Promise<Row> {
  try {
    const env = agyEnvironment();
    const [version] = await Promise.all([
      execute(agyCommand(), ['--version'], { env, timeout: 5000, maxBuffer: 128 * 1024 }),
      execute(agyCommand(), ['acp', '--help'], { env, timeout: 5000, maxBuffer: 128 * 1024 }),
    ]);
    return { available: true, version: version.stdout.trim(), acp: { available: true, protocol: 'v1' },
      messageAttribution: 1, turnContext: 0, subchat: 0,
      steering: { supported: false, version: 1, resourceKinds: [] },
      composer: { fileMentions: false, skillMentions: true, imageResources: true, slashCommands: ['model', 'skills', 'stop', 'new'] } };
  } catch { return { available: false }; }
}

// "agy models" lists variants as id-high<TAB>Name (High), while ACP
// expects separate model and thought_level values. Preserve e.g. (Neon).
async function initialModels(cwd: string): Promise<AgModel[]> {
  const models = new Map<string, AgModel>();
  try {
    const { stdout } = await execute(agyCommand(), ['models'], {
      cwd, env: agyEnvironment(), timeout: 6500, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^(\S+)\t([^\t]+)$/.exec(line.trim());
      if (!match) continue;
      const [, variant, label] = match;
      const suffix = /\s+\((low|medium|high|xhigh|max)\)$/i.exec(label);
      const level = suffix?.[1].toLowerCase();
      const effort = level && variant.endsWith('-' + level) ? level : undefined;
      const id = effort ? variant.slice(0, -effort.length - 1) : variant;
      if (!id) continue;
      const model: AgModel = models.get(id) ?? {
        id, model: id, displayName: effort ? label.slice(0, suffix!.index) : label, supportedReasoningEfforts: [],
      };
      if (effort && !model.supportedReasoningEfforts.some(item => item.reasoningEffort === effort)) {
        model.supportedReasoningEfforts.push({ reasoningEffort: effort });
      }
      models.set(id, model);
    }
  } catch {
    // Older CLIs and offline devices can still start with the native default.
    return [];
  }
  return [...models.values()];
}

function skills(taskId: string, cwd: string): Row[] {
  const home = path.join(os.homedir(), '.gemini');
  const roots = [path.join(os.homedir(), '.agents', 'skills'), path.join(home, 'antigravity', 'skills'),
    path.join(home, 'config', 'skills'), path.join(home, 'skills'), path.join(home, 'antigravity-cli', 'skills'),
    path.join(cwd, '.agent', 'skills'), path.join(cwd, '.agents', 'skills'), taskAgentSkillRoot(taskId)];
  const result = new Map<string, Row>();
  for (const directory of roots) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith('.')) continue;
      const file = path.join(directory, entry.name, 'SKILL.md');
      try {
        const body = fs.readFileSync(file, 'utf8');
        const front = row(parse(body.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || '{}'));
        result.set(entry.name, { name: entry.name, label: String(front.name ?? entry.name), description: String(front.description ?? ''), path: file,
          origin: resolveSkillOrigin({ file, cwd, providerHome: home }) });
      } catch { /* Ignore incomplete user Skills. */ }
    }
  }
  return [...result.values()];
}

async function composerSkills(taskId: string, cwd: string): Promise<Row[]> {
  const native = skills(taskId, cwd);
  const names = new Set(native.map(skill => skill.name));
  const extra = await supplementalSkills(cwd);
  // The web client references Skills by name. Keep supplemental paths local.
  return [...native, ...extra.filter(skill => !names.has(skill.name)).map(({ path: _path, ...item }) => item)];
}

async function open(client: AcpClient, capabilities: Row, cwd: string, sessionId: string, prompt: string): Promise<Row> {
  const params = { cwd, mcpServers: [], ...antigravitySystemPrompt(capabilities, prompt) };
  if (!sessionId) return client.request('session/new', params, 60_000);
  const method = row(capabilities.sessionCapabilities).resume ? 'session/resume' : 'session/load';
  if (method === 'session/load' && capabilities.loadSession !== true) throw new Error('Antigravity session recovery is unavailable');
  return client.request(method, { ...params, sessionId }, 60_000);
}
async function configuredAuthentication(client: AcpClient, init: Row): Promise<void> {
  const methods = Array.isArray(init.authMethods) ? init.authMethods.map(row) : [];
  const methodId = process.env.GEMINI_API_KEY ? 'gemini-api-key'
    : process.env.GOOGLE_CLOUD_PROJECT ? 'agent-platform' : '';
  if (!methodId || !methods.some(method => method.id === methodId)) throw new Error('Antigravity 需要登录：请在开发机运行 agy 或 agy acp --login 后重试');
  await client.request('authenticate', { methodId }, 60_000);
}
async function select(client: AcpClient, sessionId: string, setup: Row, settings: Row): Promise<Row> {
  let options = configModels(setup);
  if (typeof settings.model === 'string' && settings.model) {
    if (!options.models.some(model => model.id === settings.model)) throw new Error('Antigravity selected model is no longer available');
    if (options.modelOption) {
      const changed = await client.request('session/set_config_option', { sessionId, configId: options.modelOption, value: settings.model });
      if (changed.configOptions) setup = { ...setup, configOptions: changed.configOptions };
      options = configModels(setup);
    }
    else await client.request('session/set_model', { sessionId, modelId: settings.model });
  }
  const nativeEfforts = options.models[0]?.supportedReasoningEfforts ?? [];
  if (typeof settings.effort === 'string' && (settings.effort || nativeEfforts.some(effort => effort.reasoningEffort === settings.effort))) {
    if (!options.effortOption) throw new Error('Antigravity thinking level is unavailable');
    const changed = await client.request('session/set_config_option', { sessionId, configId: options.effortOption, value: settings.effort });
    if (changed.configOptions) setup = { ...setup, configOptions: changed.configOptions };
  }
  return setup;
}

function requiredSchemaKeys(schema: Row): ReadonlySet<string> {
  return new Set(Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === 'string') : []);
}

export function antigravityQuestions(params: Row, requestId: string): { interaction: Row; schema: Row } {
  if (params.mode !== 'form') throw new Error('Antigravity URL elicitation is unavailable in Weacon');
  const schema = row(params.requestedSchema);
  const properties = row(schema.properties);
  const required = requiredSchemaKeys(schema);
  const questions = Object.entries(properties).map(([key, raw]) => {
    const property = row(raw); const items = row(property.items);
    const values = Array.isArray(property.enum) ? property.enum : Array.isArray(items.enum) ? items.enum : [];
    return { answerKey: key, header: String(property.title ?? key).slice(0, 24), question: String(property.description ?? property.title ?? params.message ?? key),
      required: required.has(key), multiSelect: property.type === 'array', allowCustom: values.length === 0,
      options: values.map(value => ({ label: String(value), description: '' })) };
  });
  if (!questions.length) throw new Error('Antigravity returned an unsupported question schema');
  return { schema, interaction: { type: 'ask-user-question', kind: 'question', requestId, toolUseId: String(params.toolCallId ?? requestId), questions } };
}
function answer(pending: Pending, answers: Row): Row {
  const properties = row(pending.schema.properties);
  if (Object.keys(answers).some(key => !Object.hasOwn(properties, key))) throw new Error('Antigravity 问答字段无效');
  const content = Object.create(null) as Row;
  const required = requiredSchemaKeys(pending.schema);
  for (const [key, raw] of Object.entries(properties)) {
    const property = row(raw);
    const value = Object.hasOwn(answers, key) ? answers[key] : undefined;
    const emptyText = typeof value === 'string' && !value.trim();
    const emptyChoices = Array.isArray(value) && value.length === 0;
    if (value === undefined || emptyText || emptyChoices) {
      if (required.has(key)) throw new Error('缺少 Antigravity 问答答案');
      continue;
    }
    if (typeof value !== 'string' && !(Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim()))) {
      throw new Error('Antigravity 问答答案无效');
    }
    if (property.type === 'array') {
      const values = Array.isArray(value) ? value : [value];
      const choices = row(property.items).enum;
      if (Array.isArray(choices) && values.some(item => !choices.includes(item))) throw new Error('Antigravity 问答选项无效');
      content[key] = values;
    } else {
      const text = Array.isArray(value) ? value.join('\n') : value;
      if (Array.isArray(property.enum) && !property.enum.map(String).includes(text)) throw new Error('Antigravity 问答选项无效');
      if (property.type === 'boolean') { if (!['true', 'false'].includes(text)) throw new Error('请输入 true 或 false'); content[key] = text === 'true'; }
      else if (property.type === 'number' || property.type === 'integer') { const number = Number(text); if (!text.trim() || !Number.isFinite(number) || property.type === 'integer' && !Number.isInteger(number)) throw new Error('请输入有效数字'); content[key] = number; }
      else content[key] = text;
    }
  }
  return { action: 'accept', content };
}

export async function readAntigravityHistory(taskId: string, chatId: string, sessionId: string, signal?: AbortSignal): Promise<Row> {
  assertAntigravityChatNotDeleting(taskId, chatId);
  signal?.throwIfAborted();
  const meta = metadata(taskId, chatId);
  const cached = projection(taskId, chatId, sessionId);
  // The projection preserves original timestamps, action IDs, failed inputs and
  // attachments. ACP replay cannot reconstruct their relative chronology.
  // Before a native ID exists, history is restricted to this Task/Chat's projection.
  if (cached.length || !sessionId || active.has(chatId)) return { source: 'antigravity-projection', events: cached };
  let cwd: string;
  try { cwd = resolvePiCwd(taskId, String(meta.cwdRepo ?? ''), String(meta.cwdPath ?? '.')); }
  catch (error) {
    if (!cached.length) throw error;
    return { source: 'antigravity-projection', events: cached };
  }
  const client = new AcpClient(cwd);
  const abort = () => client.kill();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const init = await client.initialize();
    if (row(init.agentCapabilities).loadSession !== true) return { source: 'antigravity-projection', events: cached };
    const converter = new AntigravityEvents(undefined, sessionId);
    client.onUpdate = params => { if (params.sessionId === sessionId) converter.update(params, true); };
    // Reading history never grants pending permissions or answers a business question.
    client.onRequest = async method => method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' };
    try { await client.request('session/load', { cwd, sessionId, mcpServers: [] }, 45_000); }
    catch (error) {
      if ((error as { code?: number }).code !== -32000) throw error;
      await configuredAuthentication(client, init);
      await client.request('session/load', { cwd, sessionId, mcpServers: [] }, 45_000);
    }
    converter.flush();
    const events = converter.events.map((event, seq) => ({ action_id: `native-agy:${sessionId}`, type: 'progress',
      payload: { taskId, chatId, sessionId, seq, event, native: true, protocol: 'acp-v1' } }));
    return { source: events.length ? 'antigravity-native' : 'antigravity-projection', events: events.length ? events : cached };
  } catch (error) {
    if (!cached.length) throw error;
    return { source: 'antigravity-projection', events: cached };
  } finally {
    signal?.removeEventListener('abort', abort);
    await client.close();
  }
}

export async function taskChatSendAntigravity(payload: Row, requestedActionId?: string): Promise<ActionResult> {
  const result = (value: unknown): ActionResult => ({ ok: true, type: ACTION, result: value });
  try {
    const taskId = id(payload.taskId, 'taskId'); const chatId = id(payload.chatId, 'chatId');
    const sessionId = payload.sessionId ? id(payload.sessionId, 'sessionId') : '';
    const operation = String(payload.operation ?? 'turn');
    const running = active.get(chatId);
    const sessionMismatch = Boolean(sessionId && running?.sessionId && sessionId !== running.sessionId);
    if (running && (running.taskId !== taskId || sessionMismatch && operation !== 'answer-interaction')) {
      throw new Error('Antigravity runtime scope mismatch');
    }
    if (operation === 'interaction-state') return result({ active: Boolean(running), turnActive: Boolean(running), phase: running?.pending.size ? 'awaiting-user' : running ? 'responding' : 'idle',
      pending: running ? [...running.pending.values()][0]?.interaction ?? null : null, steering: { supported: false, canSteer: false } });
    if (operation === 'answer-interaction') {
      const requestId = String(payload.requestId ?? '');
      const pending = running?.pending.get(requestId);
      if (!running || !pending || running.interrupted || sessionMismatch) {
        return { ok: false, type: ACTION, code: 'INTERACTION_EXPIRED', error: 'Antigravity 交互已失效' };
      }
      if (!payload.answers || typeof payload.answers !== 'object' || Array.isArray(payload.answers)) {
        throw new Error('Antigravity 问答答案无效');
      }
      const response = answer(pending, row(payload.answers));
      running.pending.delete(requestId);
      pending.resolve(response);
      return result({ answered: true });
    }
    if (operation === 'command' && payload.command === 'stop') {
      if (running) {
        running.interrupted = true;
        for (const pending of running.pending.values()) pending.resolve({ action: 'cancel' });
        running.pending.clear();
        if (running.client && running.sessionId) { try { running.client.notify('session/cancel', { sessionId: running.sessionId }); } catch { /* close follows */ } }
        const timer = setTimeout(() => running.client?.kill(), 2000); timer.unref();
      }
      return result({ interrupted: Boolean(running) });
    }
    if (operation === 'history') return result(await readAntigravityHistory(taskId, chatId, sessionId));
    const cwd = resolvePiCwd(taskId, String(payload.cwdRepo ?? ''), String(payload.cwdPath ?? '.'));
    if (operation === 'options') {
      const meta = metadata(taskId, chatId);
      const options = configModels(row(meta.setup));
      const [models, availableSkills] = await Promise.all([
        !meta.sessionId && !sessionId && !running ? initialModels(cwd) : options.models,
        composerSkills(taskId, cwd),
      ]);
      return result({ ...options, models, skills: availableSkills, plugins: [],
        commands: [{ name: 'model' }, { name: 'skills' }, { name: 'stop' }, { name: 'new' }],
        resourceKinds: ['image', 'file'], resourceLimits: { maxCountPerTurn: 4, maxBytesPerResource: 10 * 1024 * 1024, acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] } });
    }
    if (operation !== 'turn') throw new Error(`Unsupported Antigravity operation: ${operation}`);
    if (running) throw new Error('Antigravity Chat already has an active turn');
    if (payload.temporaryChat || payload.subagentRequestId || (payload.subagentInjectionId && payload.agentMentionTurn !== true) || payload.turnOrigin === 'scheduled') throw new Error('Antigravity currently supports ordinary web chats only');
    assertAntigravityChatNotDeleting(taskId, chatId);
    const messageId = chatMessageId(payload);
    materializeTaskAgentRuntime(taskId, payload.taskAgentRuntime);
    const resources = resolveChatResources(chatId, payload.resources);
    const message = String(payload.text ?? '');
    if (!message.trim() && !resources.length) throw new Error('message must contain text or an attachment');
    const actionId = requestedActionId || randomUUID();
    const turn: Active = { taskId, chatId, sessionId, actionId, interrupted: false, pending: new Map() };
    const input = { text: message, cwd, mentions: payload.mentions, resources: resources.map(resource => resource.descriptor), messageId: messageId ?? actionId };
    // Accept only once the user input and its attribution ID are readable from history.
    project(taskId, chatId, turnEvent(turn, 0, 'input-received', input));
    active.set(chatId, turn);
    admitChatCreationTurn(chatId, turn.actionId);
    turn.finished = runTurn(turn, payload, cwd, input).catch(error => { console.warn('[weacon-agent] Antigravity finalization failed:', error instanceof Error ? error.message : String(error)); });
    return result({ started: true, chatId, ...(sessionId ? { sessionId } : {}) });
  } catch (error) { return { ok: false, type: ACTION, error: error instanceof Error ? error.message : String(error) }; }
}

async function runTurn(turn: Active, payload: Row, cwd: string, input: Row): Promise<void> {
  const { taskId, chatId, actionId } = turn;
  const context = taskContextEnv(taskId, 'antigravity', chatId, true);
  const env = agyEnvironment(context);
  let seq = 1; let callbacks = Promise.resolve();
  let warnedProjectionFailure = false;
  const report = (stage: string, extra: Row): void => {
    const event = turnEvent(turn, seq++, stage, extra);
    try { project(taskId, chatId, event); }
    catch (error) {
      if (stage === 'started') throw error;
      // Preserve callback delivery after the durable user event, including from stream timers.
      if (!warnedProjectionFailure) {
        warnedProjectionFailure = true;
        console.warn('[weacon-agent] Antigravity event projection failed:', error instanceof Error ? error.message : String(error));
      }
    }
    if (process.env.WEACON_URL) {
      // sendCallback persists immediately and already orders its own deliveries.
      const delivered = sendCallback(process.env.WEACON_URL, { actionId, actionType: ACTION, stage, payload: event.payload });
      callbacks = Promise.all([callbacks, delivered]).then(() => {});
    }
  };
  let delta: Row | undefined;
  let deltaTimer: NodeJS.Timeout | undefined;
  const flushDelta = () => {
    if (deltaTimer) clearTimeout(deltaTimer);
    deltaTimer = undefined;
    if (delta) { const event = delta; delta = undefined; report('progress', { event }); }
  };
  const converter = new AntigravityEvents(event => {
    const item = row(event.item);
    if (item.textDelta === true) {
      if (delta && row(delta.item).id !== item.id) flushDelta();
      delta = delta ? { ...event, item: { ...item, text: String(row(delta.item).text ?? '') + String(item.text ?? '') } } : event;
      deltaTimer ??= setTimeout(flushDelta, 100);
    } else { flushDelta(); report('progress', { event }); }
  }, actionId);
  let terminal: Row = {};
  let success = false;
  let promptSubmitted = false;
  try {
    if (turn.interrupted) throw new Error('Antigravity stopped during preparation');
    turn.client = new AcpClient(cwd, env);
    const client = turn.client;
    const init = await client.initialize();
    const capabilities = row(init.agentCapabilities);
    const meta = metadata(taskId, chatId);
    if (turn.sessionId && meta.sessionId !== turn.sessionId) throw new Error('Antigravity session does not belong to this Chat');
    let prompt = await chatTurnSystemPrompt({ taskId, chatId, provider: 'antigravity', resume: Boolean(turn.sessionId), requirementSystemPrompt: typeof payload.requirementSystemPrompt === 'string' ? payload.requirementSystemPrompt : undefined });
    prompt ||= typeof meta.systemPrompt === 'string' ? meta.systemPrompt : '';
    const staticPrompt = prompt;
    const catalog = skills(taskId, cwd);
    if (catalog.length) prompt = [prompt, 'Available Agent Skills (read the SKILL.md before applying):', ...catalog.map(skill => `${skill.name}: ${skill.description}\n${skill.path}`)].filter(Boolean).join('\n');
    client.onRequest = async (method, params) => {
      if (params.sessionId && params.sessionId !== turn.sessionId) throw new Error('Antigravity request session mismatch');
      if (turn.interrupted) return method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' };
      if (method === 'session/request_permission') {
        const options = Array.isArray(params.options) ? params.options.map(row) : [];
        const allow = options.find(option => option.kind === 'allow_once') ?? options.find(option => option.kind === 'allow_always');
        return { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } };
      }
      if (method !== 'elicitation/create') throw new Error(`Unsupported ACP client method: ${method}`);
      const requestId = randomUUID(); const question = antigravityQuestions(params, requestId);
      return new Promise<Row>(resolve => {
        turn.pending.set(requestId, { ...question, resolve: value => { report('interaction-resolved', { requestId, answers: value.content }); resolve(value); } });
        report('interaction-request', { interaction: question.interaction, requestId });
      });
    };
    let setup: Row;
    try { setup = await open(client, capabilities, cwd, turn.sessionId, prompt || ''); }
    catch (error) {
      if ((error as { code?: number }).code !== -32000) throw error;
      await configuredAuthentication(client, init);
      setup = await open(client, capabilities, cwd, turn.sessionId, prompt || '');
    }
    if (!turn.sessionId) turn.sessionId = id(setup.sessionId, 'native sessionId');
    save(taskId, chatId, { sessionId: turn.sessionId, cwdRepo: payload.cwdRepo, cwdPath: payload.cwdPath ?? '.', systemPrompt: staticPrompt, setup });
    setup = await select(client, turn.sessionId, setup, row(payload.settings));
    save(taskId, chatId, { ...metadata(taskId, chatId), setup });
    if (turn.interrupted) throw new Error('Antigravity stopped during preparation');
    const content: Row[] = [];
    const mentions = Array.isArray(payload.mentions) ? payload.mentions.map(row) : [];
    const requested = mentions.filter(mention => mention.kind === 'skill');
    // Only explicit references may bring a Codex Skill into the ACP prompt.
    if (requested.some(mention => !catalog.some(skill => skill.name === mention.name))) {
      catalog.push(...await supplementalSkills(cwd));
      if (turn.interrupted) throw new Error('Antigravity stopped during preparation');
    }
    const selected = requested.map(mention => {
      const found = catalog.find(skill => skill.name === mention.name); if (!found) throw new Error('Antigravity Skill is no longer available');
      return `Use the ${found.name} skill: ${found.path}`;
    });
    const text = [...selected, prependChatSessionMentions(String(payload.text ?? ''), payload.mentions, { taskId, chatId })].filter(Boolean).join('\n');
    if (text) content.push({ type: 'text', text });
    const resources = resolveChatResources(chatId, payload.resources);
    for (const resource of resources) {
      const { descriptor, absolutePath } = resource;
      if (descriptor.kind === 'image') {
        if (row(capabilities.promptCapabilities).image !== true) throw new Error('Antigravity CLI does not support image input');
        content.push({ type: 'image', mimeType: descriptor.mimeType, data: fs.readFileSync(absolutePath).toString('base64') });
      } else {
        if (row(capabilities.promptCapabilities).embeddedContext !== true) throw new Error('Antigravity CLI does not support file context');
        content.push({ type: 'resource_link', uri: pathToFileURL(absolutePath).href, name: descriptor.fileName, mimeType: descriptor.mimeType });
      }
    }
    report('started', { ...input, subagentFullAccess: true });
    client.onUpdate = params => {
      if (params.sessionId !== turn.sessionId) return;
      const update = row(params.update);
      if (update.sessionUpdate === 'config_option_update') {
        const updated = { ...setup, configOptions: update.configOptions };
        save(taskId, chatId, { ...metadata(taskId, chatId), setup: updated });
      }
      converter.update(params);
    };
    // Once delivery is attempted its outcome may be unknown; never auto-restore
    // a model input based on a transport failure after this boundary.
    promptSubmitted = true;
    const done = await client.request('session/prompt', { sessionId: turn.sessionId, prompt: content }, 0);
    converter.flush();
    if (turn.interrupted || done.stopReason === 'cancelled') throw new Error('Antigravity stopped');
    if (done.stopReason !== 'end_turn') throw new Error(`Antigravity ended without completion: ${String(done.stopReason ?? 'unknown')}`);
    success = true; terminal = { answer: converter.answer };
  } catch (error) {
    converter.flush();
    converter.failOpenTools();
    let message = error instanceof Error ? error.message : String(error);
    for (const [key, value] of Object.entries(env)) if (value && /KEY|TOKEN|SECRET|AUTH/.test(key)) message = message.split(value).join('[redacted]');
    terminal = { error: message.slice(0, 4000), interrupted: turn.interrupted,
      inputNotDelivered: !promptSubmitted, sessionExists: Boolean(turn.sessionId) };
  } finally {
    flushDelta();
    for (const [requestId, pending] of turn.pending) { pending.resolve({ action: 'cancel' }); report('interaction-cleared', { requestId }); }
    turn.pending.clear();
    if (turn.interrupted) turn.client?.kill();
    await turn.client?.close();
    if (active.get(chatId) === turn) active.delete(chatId);
    if (context.WEACON_TASK_CONTEXT_TOKEN) revokeTaskContext(context.WEACON_TASK_CONTEXT_TOKEN);
  }
  report(success ? 'chat-done' : 'chat-failed', terminal);
  await callbacks;
}

export function listActiveAntigravityChatIds(): string[] { return [...active.keys()]; }
export async function stopAntigravityTurns(taskId?: string, chatId?: string): Promise<void> {
  const turns = [...active.values()].filter(turn => (!taskId || turn.taskId === taskId) && (!chatId || turn.chatId === chatId));
  for (const turn of turns) { turn.interrupted = true; turn.client?.kill(); for (const pending of turn.pending.values()) pending.resolve({ action: 'cancel' }); }
  await Promise.all(turns.map(turn => turn.finished));
}
