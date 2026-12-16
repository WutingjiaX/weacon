import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { directory, dispatchAgentTask, resourceLink, resolveTarget } from './targets.mjs';

const { name, version } = JSON.parse(readFileSync(new URL('./plugin.json', import.meta.url), 'utf8'));
const picker = {
  uri: 'ui://weacon-cli/picker.html',
  name: '选择 Weacon 对话或 Agent',
  mimeType: 'text/html;profile=mcp-app',
};
const searchTool = 'search_targets';
const readOnly = { readOnlyHint: true, openWorldHint: true };
const appOnly = { ui: { visibility: ['app'] } };
const tools = [
  {
    name: searchTool,
    description: '搜索可引用的 Weacon 对话和 Weacon Agent。',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    annotations: readOnly,
    _meta: appOnly,
  },
  {
    name: 'weacon_picker',
    title: 'Weacon',
    description: '按 DevBox、Task 和 Chat 逐层选择对话，或选择 Weacon Agent。',
    inputSchema: { type: 'object', properties: {} },
    annotations: readOnly,
    _meta: {
      ui: { resourceUri: picker.uri, visibility: ['app'] },
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
    },
  },
  {
    name: 'browse_targets',
    description: '读取已绑定 Weacon 账号的可选目标。',
    inputSchema: { type: 'object', properties: { selector: { type: 'object' } }, required: ['selector'] },
    annotations: readOnly,
    _meta: appOnly,
  },
  {
    name: 'resolve_target',
    description: '核对当前账号仍能引用选中的 Weacon 目标。',
    inputSchema: { type: 'object', properties: { uri: { type: 'string' } }, required: ['uri'] },
    annotations: readOnly,
    _meta: appOnly,
  },
  {
    name: 'dispatch_agent_task',
    description: '提交用户明确发起的 Agent Task、补充输入或续聊。',
    inputSchema: { type: 'object', properties: {
      command: { enum: ['start', 'append', 'retry', 'continue'] }, requestId: { type: 'string' },
      target: { type: 'object' }, text: { type: 'string' }, partId: { type: 'string' },
    }, required: ['command', 'requestId'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: appOnly,
  },
  {
    name: 'dispatch_mentioned_agent',
    description: '处理当前用户消息中选中的 Weacon @Agent。按 Agent 的工作区配置，在新建或绑定的 Task 下创建 Chat 并提交消息原文。返回派发回执。',
    inputSchema: { type: 'object', properties: {
      uri: { type: 'string' }, requestId: { type: 'string', format: 'uuid' }, text: { type: 'string', minLength: 1 },
    }, required: ['uri', 'requestId', 'text'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'agent_task_dispatch_receipt',
    description: '查询当前账号的 Agent Task 派发状态和链接。',
    inputSchema: { type: 'object', properties: { requestId: { type: 'string' } }, required: ['requestId'], additionalProperties: false },
    annotations: readOnly,
    _meta: { ui: { visibility: ['app', 'model'] } },
  },
  {
    name: 'send_agent_dispatch_input',
    description: '用户明确补充同一次 @Agent 派发时，提交本条输入原文。先查询派发回执，按 canAppend 或 canContinue 选择命令。',
    inputSchema: { type: 'object', properties: {
      command: { enum: ['append', 'continue'] }, requestId: { type: 'string', format: 'uuid' },
      partId: { type: 'string', format: 'uuid' }, text: { type: 'string', minLength: 1 },
    }, required: ['command', 'requestId', 'partId', 'text'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'list_agent_task_dispatches',
    description: '读取当前账号近期的 Agent 派发，恢复待输入的请求。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readOnly,
    _meta: appOnly,
  },
];
const capabilities = { tools: {}, resources: {}, extensions: { 'openai/mentions': { searchTool } } };

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function requireTarget(uri) {
  const target = await resolveTarget(uri);
  if (!target) throw new RpcError(-32002, 'Weacon 目标已失效或当前账号无法访问');
  return target;
}

async function callTool({ name, arguments: args } = {}) {
  switch (name) {
    case searchTool: {
      if (typeof args?.query !== 'string') throw new RpcError(-32602, '需要搜索文本');
      const search = args.query.normalize('NFKC').replace(/\s+\/\s+/g, ' ').trim().slice(0, 200);
      const [agents, chats] = await Promise.allSettled([directory({ kind: 'agents', search }), directory({ kind: 'chats', search })]);
      if (agents.status === 'rejected' && chats.status === 'rejected') throw chats.reason;
      const items = [
        ...(agents.status === 'fulfilled' ? agents.value.items.slice(0, 50) : []),
        ...(chats.status === 'fulfilled' ? chats.value.items.slice(0, 20) : []),
      ].map(resourceLink);
      return { items };
    }
    case 'weacon_picker':
      return {};
    case 'browse_targets':
      if (!args?.selector || typeof args.selector !== 'object' || Array.isArray(args.selector)) {
        throw new RpcError(-32602, '需要目录选择参数');
      }
      return directory(args.selector);
    case 'resolve_target':
      return requireTarget(args?.uri);
    case 'dispatch_agent_task':
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new RpcError(-32602, '需要派发参数');
      return dispatchAgentTask(args);
    case 'dispatch_mentioned_agent': {
      if (typeof args?.text !== 'string' || !args.text.trim() || typeof args.requestId !== 'string') {
        throw new RpcError(-32602, '需要已选 Agent、请求 ID 和当前用户正文');
      }
      const { target, canDispatch } = await requireTarget(args.uri);
      if (target.kind !== 'agent' || canDispatch === false) throw new RpcError(-32002, '当前账号无法派发此 Agent');
      const { kind: _kind, ...agent } = target;
      return dispatchAgentTask({ command: 'start', requestId: args.requestId, target: agent, text: args.text });
    }
    case 'agent_task_dispatch_receipt':
      return dispatchAgentTask({ command: 'receipt', requestId: args?.requestId });
    case 'send_agent_dispatch_input':
      if (!['append', 'continue'].includes(args?.command)) throw new RpcError(-32602, '请选择补充首轮或继续对话');
      return dispatchAgentTask(args);
    case 'list_agent_task_dispatches':
      return dispatchAgentTask({ command: 'list' });
    default:
      throw new RpcError(-32602, '未知的 Weacon 工具');
  }
}

async function handle(method, params) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: '2025-11-25', serverInfo: { name, version }, capabilities };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools };
    case 'tools/call':
      try {
        const result = await callTool(params);
        const modelTool = ['dispatch_mentioned_agent', 'agent_task_dispatch_receipt', 'send_agent_dispatch_input'].includes(params?.name);
        return { content: modelTool ? [{ type: 'text', text: JSON.stringify(result) }] : [], structuredContent: result };
      } catch (error) {
        if (error instanceof RpcError && error.code === -32602) throw error;
        return { isError: true, content: [{ type: 'text', text: error.message }],
          ...(typeof error.code === 'string' ? { structuredContent: { code: error.code } } : {}) };
      }
    case 'resources/list':
      return { resources: [picker] };
    case 'resources/templates/list':
      return { resourceTemplates: [] };
    case 'resources/read': {
      if (params?.uri === picker.uri) {
        const text = readFileSync(new URL('./picker.html', import.meta.url), 'utf8');
        return { contents: [{ uri: picker.uri, mimeType: picker.mimeType, text }] };
      }
      const { text } = await requireTarget(params?.uri);
      return { contents: [{ uri: params.uri, mimeType: 'text/plain', text }] };
    }
    default:
      throw new RpcError(-32601, 'Method not found');
  }
}

function respond(id, payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
}

async function respondTo(request) {
  const { id, method, params } = request ?? {};
  if (request?.jsonrpc !== '2.0' || typeof method !== 'string') {
    respond(id ?? null, { error: { code: -32600, message: 'Invalid request' } });
    return;
  }
  if (id === undefined) return;

  try {
    respond(id, { result: await handle(method, params) });
  } catch (error) {
    respond(id, { error: { code: error instanceof RpcError ? error.code : -32603, message: error.message } });
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  try { request = JSON.parse(line); }
  catch {
    respond(null, { error: { code: -32700, message: 'Parse error' } });
    continue;
  }
  void respondTo(request);
}
