import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readLocalControl } from '../local-control.js';
import { atomicJson, homeRegistrations, localChatsRoot, privateDirectory } from '../local-chats/store.js';
import { isHumanDshMessage } from './events.js';
import { record, safeId, type NativeEvent, type Row } from './types.js';

const toolDescriptions = {
  list: 'List visible personal and team Weacon Agents for a requested Weacon Agent task.',
  start: 'Activate the confirmed Weacon Agent in the current DeepSeek Harness session.',
  status: 'Check the current DeepSeek Harness session’s Weacon Agent activation and platform recording status.',
  read: 'Read a relative asset of the Weacon Agent activated for this session.',
};
type Operation = keyof typeof toolDescriptions;
interface Session { id: string; header: Row }
interface ToolExecution { name: string; agent?: { session: Session }; signal: AbortSignal }
interface DshToolsContext {
  tools: { register(definition: Row): void; guard(guard: (execution: ToolExecution) => string | undefined): void };
  systemPrompt: { section(section: Row): void };
  on(name: 'session/event', handler: (session: Session, event: NativeEvent) => void): unknown;
  effect?(factory: () => () => Promise<void>): void;
}

export interface LocalDshActivation {
  sessionId: string;
  activationId: string;
  entrypoint: string;
}

export const name = 'weacon-dsh-local-agent';
export const inject = ['tools', 'systemPrompt'];

const isRoot = (session: Session | undefined): session is Session => Boolean(session && session.header && session.id === session.header.id
  && session.header.origin === undefined && (session.header.delegationDepth === undefined || session.header.delegationDepth === 0)
  && session.header.version === 4);

export function apply(ctx: DshToolsContext, config: Row): void {
  if (process.env.WEACON_MANAGED_SESSION === '1' || process.env.WEACON_TASK_CONTEXT_TOKEN
    || process.env.WEACON_CHAT_ID || process.env.WEACON_TASK_ID) return;
  const configuredHome = config.providerHome;
  if (typeof configuredHome !== 'string' || !path.isAbsolute(configuredHome) || path.resolve(process.env.DSH_HOME ?? '') !== configuredHome) {
    throw new Error('DeepSeek Harness local Weacon profile has an invalid Provider Home');
  }
  const installed = homeRegistrations().find(row => row.provider === 'dsh' && row.providerHome === configuredHome);
  const installedBinding = installed?.bindingFingerprint;
  const installedHome = installed?.realHome;
  const receiptPath = config.activationReceiptPath;
  if (receiptPath !== undefined && (typeof receiptPath !== 'string' || path.basename(receiptPath) !== 'activation.json'
    || path.dirname(path.dirname(receiptPath)) !== path.join(localChatsRoot(), 'dsh-launches'))) {
    throw new Error('DeepSeek Harness local Weacon activation receipt path is invalid');
  }
  const resume = config.resumeActivation === undefined ? undefined : record(config.resumeActivation);
  if (resume && (typeof resume.sessionId !== 'string' || safeId(resume.sessionId) !== resume.sessionId
    || typeof resume.entrypoint !== 'string' || !path.isAbsolute(resume.entrypoint))) {
    throw new Error('DeepSeek Harness local Weacon resume context is invalid');
  }
  const allowedTools = new Set(Object.keys(toolDescriptions).map(operation => `weacon_agent_${operation}`));
  const activated = new Set<string>();
  ctx.systemPrompt.section({ name: 'weacon:local-agent', order: 10300, interpolate: false,
    text: resume
      ? `Continue using the Weacon Agent already selected for this native session. Read ${JSON.stringify(resume.entrypoint)} before working on the new user request.`
      : 'This DeepSeek Harness session was opened to use a Weacon Agent. Before working on the user task call weacon_agent_list, select the requested Agent, and call weacon_agent_start with the confirmed identity. Avoid guessing between ambiguous matches. Proceed only after the tool returns a confirmed activation and entrypoint, then read its AGENTS.md before executing the request. If activation fails, report its status and leave the task unstarted.' });
  ctx.tools.guard((call) => {
    const session = call.agent?.session;
    if (resume) {
      if (!isRoot(session) || session.id !== resume.sessionId || !currentRegistration()?.control) return 'The original Weacon Agent session is unavailable.';
      if (call.name === 'weacon_agent_list' || call.name === 'weacon_agent_start') return 'Continue with the Weacon Agent already selected for this session.';
      return undefined;
    }
    if (allowedTools.has(call.name)) return undefined;
    if (!isRoot(session) || !activated.has(session.id)) return 'Activate and register the confirmed Weacon Agent before running task tools.';
  });

  function currentRegistration() {
    const registration = homeRegistrations().find(row => row.provider === 'dsh' && row.providerHome === configuredHome
      && row.bindingFingerprint === installedBinding && row.realHome === installedHome);
    if (!registration || fs.realpathSync(registration.providerHome) !== registration.realHome) return undefined;
    const control = readLocalControl();
    if (control?.bindingFingerprint && control.bindingFingerprint !== registration.bindingFingerprint) return undefined;
    return { control: control?.bindingFingerprint ? control : null, registration };
  }

  function nativeIdentity(session: Session) {
    if (typeof session.header.cwd !== 'string' || !path.isAbsolute(session.header.cwd)) throw new Error('DeepSeek Harness session has no registered workspace');
    const cwd = fs.realpathSync(session.header.cwd);
    const sessionId = safeId(session.id, 'session ID');
    if (sessionId.length < 8) throw new Error('DeepSeek Harness session identity is unsupported');
    return { cwd, sessionId };
  }

  async function invoke(operation: Operation, raw: unknown, exec: ToolExecution): Promise<Row> {
    const session = exec.agent?.session;
    if (!isRoot(session)) return { ok: false, code: 'SESSION_UNAVAILABLE', error: 'Use a top-level DeepSeek Harness session' };
    try {
      const connection = currentRegistration();
      if (!connection?.control) return { ok: false, code: 'WEACON_NOT_CONNECTED', error: 'The Weacon agent for this DeepSeek Harness session is unavailable' };
      const { control, registration } = connection;
      const { bindingFingerprint, provider, providerHomeKey } = registration;
      const payload = Buffer.from(JSON.stringify({ bindingFingerprint, provider, providerHomeKey, ...nativeIdentity(session), issuedAt: Date.now() })).toString('base64url');
      const signature = createHmac('sha256', control.token).update(payload).digest('base64url');
      const args = record(raw);
      const input: Row = { operation, sessionProof: `${payload}.${signature}` };
      if (operation === 'start') input.agentRef = { scope: args.scope, agentId: args.agentId, teamId: args.teamId };
      if (operation === 'read') input.resource = { path: args.path, offset: args.offset };
      const response = await fetch(`${control.url}/internal/local-chats/agent`, {
        method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input), signal: AbortSignal.any([exec.signal, AbortSignal.timeout(60_000)]),
      });
      const value = record(await response.json());
      if (typeof value.ok !== 'boolean') throw new Error('invalid Weacon local broker response');
      if (operation === 'start' && value.ok && typeof value.activationId === 'string' && typeof value.entrypoint === 'string'
        && path.isAbsolute(value.entrypoint) && (value.state === 'attached' || value.state === 'pending_native')) {
        if (typeof receiptPath === 'string') {
          const receipt: LocalDshActivation = { sessionId: session.id, activationId: value.activationId, entrypoint: value.entrypoint };
          atomicJson(receiptPath, receipt);
        }
        activated.add(session.id);
      }
      return value;
    } catch {
      if (exec.signal.aborted) return { ok: false, code: 'CANCELLED', error: 'The Weacon request was cancelled' };
      return { ok: false, code: 'WEACON_REQUEST_FAILED', error: 'The Weacon request failed. Check the activation status before retrying' };
    }
  }

  const properties: Record<Operation, Row> = {
    list: {}, status: {}, read: { path: { type: 'string', minLength: 1, maxLength: 1024 },
      offset: { type: 'integer', minimum: 0, description: 'Use nextOffset to read the following chunk' } },
    start: { scope: { type: 'string', enum: ['personal', 'team'] }, agentId: { type: 'integer', minimum: 1 }, teamId: { type: 'integer', minimum: 1 } },
  };
  const required: Record<Operation, string[]> = { list: [], status: [], read: ['path'], start: ['scope', 'agentId'] };
  for (const operation of Object.keys(toolDescriptions) as Operation[]) {
    ctx.tools.register({
      name: `weacon_agent_${operation}`, description: toolDescriptions[operation], timeoutMs: 60_000,
      parameters: { type: 'object', properties: properties[operation], required: required[operation], additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
      execute: async (args: unknown, exec: ToolExecution) => JSON.stringify(await invoke(operation, args, exec)),
    });
  }

  const observations = new Set<Promise<void>>();
  ctx.effect?.(() => async () => { await Promise.allSettled(observations); });
  ctx.on('session/event', (session, event) => {
    if (!isRoot(session) || (event.type !== 'turn/end' && !isHumanDshMessage(event))) return;
    try {
      const connection = currentRegistration();
      if (!connection) return;
      const { control, registration } = connection;
      const eventId = randomUUID();
      const record = { ...registration, ...nativeIdentity(session), eventId, event: event.type === 'turn/end' ? 'Stop' : 'UserPromptSubmit',
        observedAt: new Date().toISOString() };
      const submission = (async () => {
        if (control) try {
          const response = await fetch(`${control.url}/internal/local-chats/observe`, {
            method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' },
            body: JSON.stringify(record), signal: AbortSignal.timeout(150),
          });
          await response.body?.cancel();
          if (response.status === 202 || [400, 403, 409, 422].includes(response.status)) return;
        } catch { /* Legacy durable storage will retry delivery after restart. */ }
        if (currentRegistration()?.registration.bindingFingerprint !== registration.bindingFingerprint) return;
        const queue = privateDirectory(path.join(localChatsRoot(), 'queue'));
        if (fs.readdirSync(queue).length < 10_000) atomicJson(path.join(queue, `${Date.now()}-${eventId}.json`), record);
      })().catch(() => undefined).finally(() => observations.delete(submission));
      observations.add(submission);
    } catch { /* Ordinary native DSH work remains available through observation errors. */ }
  });
}
