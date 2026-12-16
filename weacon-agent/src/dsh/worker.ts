/** Executed only by the isolated runtime's Node. No dsh imports in the resident Agent. */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { record, textBlocks, DSH_VERSION, type Row, type DshLaunch, type NativeEvent } from './types.js';
import { writeDshBundle, type BundleStore } from './bundle.js';

interface Subscription { next(): Promise<{ method: string; params: Row }>; tryNext(): { method: string; params: Row } | undefined; close(): void }
interface Client {
  start(): void; initialize(params: Row): Promise<unknown>; prompt(id: string, blocks: Row[]): Promise<string>;
  request(method: string, params?: Row): Promise<unknown>; close(): Promise<void>;
  subscribe(): Subscription; onRequest(handler: (method: string, params: Row) => Promise<unknown>): void;
}
interface Handle { header: Row; read(): Promise<{ events: NativeEvent[] }>; close(): Promise<void> }
interface Context {
  plugin(plugin: unknown, config?: Row): { await(): Promise<void> };
  get(service: string): unknown;
  fiber: { dispose(): Promise<void> };
}
const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
let client: Client | undefined;
let stopping = false;
let started = false;
let interactive = true;
let output = Promise.resolve();
let outputFailed = false;
function send(type: string, payload: unknown = {}): void {
  output = output.then(() => new Promise<void>((resolve, reject) => {
    if (!process.connected || !process.send) return reject(new Error('dsh host disconnected'));
    process.send({ type, payload }, error => error ? reject(error) : resolve());
  })).catch(() => { outputFailed = true; });
}
async function control(input: DshLaunch, method: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect(String(input.controlSocket));
    let buffer = '';
    let completed = false;
    socket.setTimeout(30_000, () => socket.destroy(new Error('dsh native control timed out')));
    socket.once('error', reject);
    socket.once('connect', () => socket.write(`${JSON.stringify({ method, sessionId: input.sessionId, permission: input.permission, plan: input.plan, effort: input.effort })}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        try {
          const response = record(JSON.parse(line));
          if (method === 'compact' && response.accepted === true) {
            socket.setTimeout(0);
            send('command-progress', { command: 'compact', phase: 'running' });
          } else {
            completed = true;
            response.ok ? resolve() : reject(new Error(String(response.error)));
          }
        } catch (error) { completed = true; socket.destroy(); reject(error); }
      }
    });
    socket.once('close', () => {
      if (!completed) reject(new Error('dsh native control closed without completion'));
    });
  });
}
function question(kind: string, params: Row, signal?: AbortSignal): Promise<unknown> {
  if (!interactive) return kind === 'approval' ? Promise.resolve({ outcome: 'rejected' }) : Promise.reject(new Error('unattended dsh task cannot wait for user input'));
  // Native question handles are process-local and may repeat after resume.
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const abort = () => { pending.delete(id); send('interaction-cancelled', { requestId: id }); reject(new Error('dsh interaction cancelled')); };
    const finish = (value: unknown) => { signal?.removeEventListener('abort', abort); pending.delete(id); resolve(value); };
    pending.set(id, { resolve: finish, reject });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    send('interaction', { ...params, requestId: id, kind });
  });
}
async function run(input: DshLaunch): Promise<void> {
  interactive = input.interactive !== false;
  const require = createRequire(path.join(String(process.argv[2]), 'package.json'));
  const load = async (name: string): Promise<Row> => await import(pathToFileURL(require.resolve(name)).href) as Row;
  const installed = record(JSON.parse(fs.readFileSync(require.resolve('@deepseek-ai/dsh/package.json'), 'utf8')));
  if (installed.version !== DSH_VERSION) throw new Error('dsh runtime version mismatch');
  if (input.operation === 'probe') { await load('@deepseek-ai/dsh-sdk-client'); send('result', { version: DSH_VERSION }); return; }
  if (input.operation === 'credentials') {
    const { Context } = await load('@deepseek-ai/cordis');
    const ctx = new (Context as new () => Context)();
    try {
      const local = await load('@deepseek-ai/dsh-credentials-local');
      await ctx.plugin(local.default, { dshHome: input.home, watch: false }).await();
      const store = ctx.get('credentials') as { set(key: string, value: string): Promise<void>; unset(key: string): Promise<void> };
      const updates = record(input.updates);
      for (const [key, value] of Object.entries(updates)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') throw new Error('invalid credential reference');
        if (value) await store.set(key, value); else await store.unset(key);
      }
      send('result', { saved: true });
    } finally { await ctx.fiber.dispose(); }
    return;
  }
  if (input.operation === 'options') {
    const mod = await load('@deepseek-ai/dsh-llm-deepseek');
    const resolve = mod.resolveAdapterOptions as (options: Row) => Row;
    const { Context } = await load('@deepseek-ai/cordis');
    const ctx = new (Context as new () => Context)();
    try {
      const skills = await load('@deepseek-ai/dsh-skill');
      await ctx.plugin(skills.default).await();
      await ctx.plugin(await load('@deepseek-ai/dsh-skill-filesystem'), { dshHome: input.home, customSkillDirs: input.skillDirs ?? [], watch: false }).await();
      const registry = ctx.get('skills') as { list(): Promise<Row[]> };
      send('result', { models: resolve({}).models, skills: await registry.list() });
    } finally { await ctx.fiber.dispose(); }
    return;
  }
  if (input.operation === 'history' || input.operation === 'stat' || input.operation === 'export') {
    const mod = await load('@deepseek-ai/cordis');
    const ctx = new (mod.Context as new () => Context)();
    let handle: Handle | undefined;
    try {
      const persistence = await load('@deepseek-ai/dsh-session-persistence-jsonl');
      await ctx.plugin(persistence, { root: path.join(input.home, 'sessions'), compression: 'none' }).await();
      if (input.operation === 'export') {
        await writeDshBundle(ctx.get('sessionPersistence') as BundleStore, input.home, input.sessionId, String(input.output), () => stopping);
        send('result', { format: 'dsh-bundle-v1' }); return;
      }
      if (input.operation === 'stat') {
        const store = ctx.get('sessionPersistence') as { stat(id: string): Promise<unknown> };
        send('result', { exists: Boolean(await store.stat(input.sessionId)) }); return;
      }
      handle = await (ctx.get('sessionPersistence') as { open(id: string, mode: string): Promise<Handle> }).open(input.sessionId, 'read');
      const { events } = await handle.read();
      send('result', { header: handle.header, events });
    } finally { await handle?.close(); await ctx.fiber.dispose(); }
    return;
  }
  const sdk = await load('@deepseek-ai/dsh-sdk-client');
  const Client = sdk.HarnessClient as new (options: Row) => Client;
  client = new Client({ dshHome: input.home, processCwd: input.cwd, patches: [input.patch],
    initializeTimeoutMs: 30_000, env: { ...process.env, DSH_PERMISSION_MODE: input.permission },
    onUserQuestion: (params: Row, context: { signal: AbortSignal }) => question('question', params, context.signal) });
  client.start();
  client.onRequest((method, params) => {
    if (method !== 'approval/request') return Promise.reject(new Error('unsupported dsh request'));
    return question('approval', params);
  });
  const sub = client.subscribe();
  let rootReason: Row | undefined;
  let answer = '';
  let observing = false;
  let observationFailed: unknown;
  const observe = async () => {
    try {
      for (;;) {
        const value = await sub.next();
        if (value.method !== 'session.event' || value.params.sessionId !== input.sessionId) continue;
        const event = record(value.params.event) as NativeEvent;
        if (observing && event.type === 'turn/end' && (!rootReason || rootReason.kind === 'completed')) rootReason = record(event.data.reason);
        if (observing && event.type === 'assistant/message' && event.surfaceOp !== 'replace') {
          const text = textBlocks(record(event.data.message).content);
          if (text) answer = text;
        }
        send('event', event);
      }
    } catch (error) { observationFailed = error; }
  };
  const observer = observe();
  try {
    await client.initialize({ cwd: input.cwd, provider: input.provider, model: input.model, approvalRequests: true,
      ...(input.effort ? { reasoningEffort: input.effort } : {}) });
    if (stopping) throw new Error('dsh stopped during initialization');
    if (input.resume) await client.request('session/resume', { sessionId: input.sessionId });
    else await client.request('session/working-directory/get', { sessionId: input.sessionId });
    await control(input, 'prepare');
    observing = true;
    if (input.command) {
      if (input.command !== '/compact') throw new Error('dsh command unavailable');
      await control(input, 'compact');
      await client.request('session/wait', { sessionId: input.sessionId });
    } else {
      const messageId = await client.prompt(input.sessionId, input.content);
      send('accepted', { nativeMessageId: messageId });
      await client.request('session/wait', { sessionId: input.sessionId });
    }
    if (observationFailed) throw observationFailed;
    // shutdown is a native durability barrier. Report completion only after it returns.
    await client.close();
    await observer;
    send('result', { reason: rootReason ?? (input.command ? { kind: 'completed' } : null), answer });
  } finally {
    sub.close();
    await client.close();
  }
}
process.on('message', (raw: unknown) => {
  const message = record(raw);
  if (message.type === 'answer') {
    const id = String(message.requestId);
    pending.get(id)?.resolve(message.answer);
  }
  if (message.type === 'stop') { stopping = true; void client?.close(); }
  if (message.type === 'start' && !started) {
    started = true;
    void run(message.payload as DshLaunch).catch((error: unknown) => {
      send('error', { error: error instanceof Error ? error.message : 'dsh runtime failed' });
      process.exitCode = 1;
    }).finally(async () => {
      for (const item of pending.values()) item.reject(new Error('dsh runtime exited'));
      pending.clear();
      // Large history replies must finish their IPC write before disconnect.
      await output;
      if (outputFailed) process.exitCode = 1;
      if (process.connected) process.disconnect?.();
    });
  }
});
process.on('disconnect', () => { stopping = true; void client?.close(); });
