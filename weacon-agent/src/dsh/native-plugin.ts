/** Native Cordis extension for the published SDK's missing control methods. */
import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { record, type Row } from './types.js';

interface Agent {
  id: string; session: unknown;
  model: { current(): Readonly<Row> | undefined; select(selection: Row): void };
  ctx: { on(name: 'agent/pre-step', handler: (params: Row, next: (params: Row) => Promise<unknown>) => Promise<unknown>): unknown };
}
interface NativeContext {
  agents: { get(id: string): Agent | undefined };
  permissionPresets: { set(session: unknown, preset: string): void };
  planMode: { set(agent: Agent, active: boolean): unknown };
  commands: { execute(agent: Agent, text: string, attachments: unknown[], signal: AbortSignal): Promise<{ result: { kind: string; text?: string } } | undefined> };
  systemPrompt: { section(section: Row): unknown };
  effect(factory: () => () => unknown): void;
  on(name: 'agent/created', handler: (payload: { agent: Agent }) => void): unknown;
}
export const name = 'weacon-dsh-control';
export const inject = ['agents', 'permissionPresets', 'planMode', 'commands', 'systemPrompt'];
export async function apply(ctx: NativeContext, config: Row): Promise<void> {
  if (typeof config.systemPrompt === 'string' && config.systemPrompt) {
    ctx.systemPrompt.section({ name: 'weacon:trusted-context', order: 10300, text: config.systemPrompt, interpolate: false });
  }
  const socketPath = String(config.socketPath);
  const sessionId = String(config.sessionId);
  if (typeof config.clientMessageId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(config.clientMessageId)) {
    const require = createRequire(path.join(String(config.runtimeRoot), 'package.json'));
    const mod = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href) as Row;
    const append = mod.appendPluginRecord as (session: unknown, type: string, data: Row) => unknown;
    ctx.on('agent/created', ({ agent }) => {
      if (agent.id !== sessionId) return;
      let mapped = false;
      agent.ctx.on('agent/pre-step', async (params, next) => {
        const messages = (Array.isArray(params.messages) ? params.messages : []).map(record).filter(message => record(message.source).kind === 'user');
        if (!mapped && messages.length === 1) {
          // This runs outside session/event publication and before user-message admission.
          // The ignorable native record never enters model input and survives native resume.
          append(agent.session, 'plugin:weacon/message-attribution', { messageId: config.clientMessageId, nativeMessageId: messages[0].id });
          mapped = true;
        }
        return await next(params);
      });
    });
  }
  const sockets = new Set<net.Socket>();
  const controller = new AbortController();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let buffer = '';
    let consumed = false;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      if (consumed) return;
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > 8192) { socket.destroy(); return; }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      consumed = true;
      void (async () => {
        const request = record(JSON.parse(buffer.slice(0, newline)));
        if (request.sessionId !== sessionId) throw new Error('dsh control session mismatch');
        const agent = ctx.agents.get(sessionId);
        if (!agent) throw new Error('dsh session is not live');
        if (request.method === 'prepare') {
          if (!['workspace-write', 'danger-full-access'].includes(String(request.permission))) throw new Error('invalid dsh permission');
          ctx.permissionPresets.set(agent.session, String(request.permission));
          ctx.planMode.set(agent, request.plan === true);
          if (typeof request.effort === 'string') {
            const selection = agent.model.current();
            if (!selection) throw new Error('dsh model selection unavailable');
            const next = { ...selection };
            if (request.effort) next.reasoningEffort = request.effort;
            else delete next.reasoningEffort;
            agent.model.select(next);
          }
          return {};
        }
        if (request.method === 'compact') {
          // The control deadline covers acceptance. The native summary may
          // legitimately take minutes; cancellation follows runtime disposal.
          socket.write(`${JSON.stringify({ accepted: true })}\n`);
          const execution = await ctx.commands.execute(agent, '/compact', [], controller.signal);
          if (!execution || execution.result.kind !== 'success') throw new Error(execution?.result.text ?? 'dsh compact command unavailable');
          return execution.result;
        }
        throw new Error('unsupported dsh control method');
      })().then((result) => socket.end(`${JSON.stringify({ ok: true, result })}\n`),
        (error: unknown) => socket.end(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'dsh control failed' })}\n`));
    });
  });
  ctx.effect(() => () => {
    controller.abort();
    for (const socket of sockets) socket.destroy();
    server.close();
    fs.rmSync(socketPath, { force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { fs.chmodSync(socketPath, 0o600); resolve(); });
  });
}
