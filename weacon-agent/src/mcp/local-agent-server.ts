#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline';
import { readLocalControl } from '../local-control.js';
import { LOCAL_AGENT_SERVER, LOCAL_AGENT_TOOL_PROVIDERS, LOCAL_AGENT_TOOL_REFERENCE, localAgentToolArguments, localAgentToolOperation } from '../local-chats/tool-context.js';

const [, , provider, providerHome] = process.argv;
const active = LOCAL_AGENT_TOOL_PROVIDERS.includes(provider as typeof LOCAL_AGENT_TOOL_PROVIDERS[number])
  && typeof providerHome === 'string' && path.isAbsolute(providerHome)
  && process.env.WEACON_MANAGED_SESSION !== '1' && !process.env.WEACON_TASK_CONTEXT_TOKEN && !process.env.WEACON_CHAT_ID && !process.env.WEACON_TASK_ID;

const empty = { type: 'object', properties: {}, additionalProperties: false };
const tools = [
  { name: 'list', description: 'List Weacon Agents visible to the current bound user in the active native terminal session.', inputSchema: empty,
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'start', description: 'Prepare the selected Weacon Agent for this native session and register it on Weacon. Only use after the user asks to run an Agent and the choice is unambiguous.',
    inputSchema: { type: 'object', required: ['scope', 'agentId'], additionalProperties: false, properties: {
      scope: { type: 'string', enum: ['personal', 'team'] }, agentId: { type: 'integer', minimum: 1 }, teamId: { type: 'integer', minimum: 1 },
    } }, annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'status', description: 'Check the Weacon Agent registration for this native terminal session.', inputSchema: empty,
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'read', description: 'Read a file in the Agent asset package already authorized for this native session.',
    inputSchema: { type: 'object', required: ['path'], additionalProperties: false, properties: {
      path: { type: 'string', minLength: 1, maxLength: 1024 }, offset: { type: 'integer', minimum: 0, description: 'Use nextOffset to read the following chunk' },
    } },
    annotations: { readOnlyHint: true, openWorldHint: false } },
];

type Control = NonNullable<ReturnType<typeof readLocalControl>>;
async function request(control: Control, endpoint: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = new URL(control.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
    || url.pathname !== '/' || url.hash || url.search || !url.port) throw new Error('Invalid local Weacon Agent address');
  let response: Response;
  try {
    response = await fetch(new URL(`/internal/local-chats/${endpoint}`, url), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(55_000),
      headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (error) {
    const code = (error as { cause?: { code?: string } }).cause?.code;
    throw new Error(code === 'EPERM' || code === 'EACCES'
      ? 'This execution environment refused access to the local Weacon Agent. Check native tool approval.'
      : 'The local Weacon Agent did not respond. Check the current Agent with weacon-agent plugin doctor.');
  }
  let result: Record<string, unknown>;
  try { result = await response.json() as Record<string, unknown>; }
  catch { throw new Error('Unexpected Weacon Agent response. Check that the running Agent supports local Agent tools.'); }
  if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.ok !== 'boolean') {
    throw new Error(`Unexpected local Weacon Agent response (HTTP ${response.status})`);
  }
  return result;
}

async function call(params: Record<string, unknown>) {
  if (!active) throw new Error('Weacon local Agent tools must run in an approved native terminal installation');
  const operation = localAgentToolOperation(params.name);
  const supplied = params.arguments;
  const { [LOCAL_AGENT_TOOL_REFERENCE]: toolReference, ...businessArgs } = provider === 'antigravity'
    && supplied && typeof supplied === 'object' && !Array.isArray(supplied) ? supplied as Record<string, unknown> : {};
  const args = localAgentToolArguments(operation, provider === 'antigravity' ? businessArgs : supplied);
  const control = readLocalControl();
  if (!control) throw new Error('The local Weacon Agent could not be discovered. Run weacon-agent plugin doctor.');
  const resolved = await request(control, 'tool-context', { provider, providerHome, tool: operation, arguments: args,
    metadata: params._meta, ...(provider === 'antigravity' ? { toolReference } : {}) });
  if (resolved.ok !== true || typeof resolved.sessionProof !== 'string') {
    throw new Error(typeof resolved.error === 'string' ? resolved.error : 'Weacon Agent returned an invalid native session context');
  }
  const result = await request(control, 'agent', { operation, sessionProof: resolved.sessionProof,
    ...(operation === 'start' ? { agentRef: args } : {}), ...(operation === 'read' ? { resource: args } : {}) });
  return { ...(result.ok !== true ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(result) }] };
}

interface RpcRequest { jsonrpc: '2.0'; id?: number | string | null; method?: string; params?: Record<string, unknown> }

function reply(request: RpcRequest, value: { result: unknown } | { error: { code: number; message: string } }) {
  if (request.id !== undefined && request.id !== null) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, ...value })}\n`);
}

async function handle(request: RpcRequest) {
  if (request.jsonrpc !== '2.0' || request.id === undefined || request.id === null) return;
  switch (request.method) {
    case 'initialize': {
      const version = request.params?.protocolVersion;
      const protocolVersion = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(String(version)) ? version : '2025-11-25';
      reply(request, { result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: LOCAL_AGENT_SERVER, version: '1.0.0' } } });
      return;
    }
    case 'ping': reply(request, { result: {} }); return;
    case 'tools/list': {
      const listed = provider === 'antigravity' ? tools.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema,
        properties: { ...tool.inputSchema.properties, [LOCAL_AGENT_TOOL_REFERENCE]: { type: 'string', description: 'Reserved for the host; leave unset.' } },
      } })) : tools;
      reply(request, { result: { tools: active ? listed : [] } }); return;
    }
    case 'tools/call': {
      try { reply(request, { result: await call(request.params ?? {}) }); }
      catch (error) { reply(request, { result: { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Weacon Agent tool failed' }] } }); }
      return;
    }
    default: reply(request, { error: { code: -32601, message: 'Method not found' } });
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim() || Buffer.byteLength(line) > 32_768) return;
  try {
    const request: unknown = JSON.parse(line);
    if (request && typeof request === 'object') void handle(request as RpcRequest);
  } catch { /* Ignore non-protocol lines from the stdio client. */ }
});
