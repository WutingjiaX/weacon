#!/usr/bin/env node
/**
 * weacon-subagent-mcp — 最小 stdio MCP server（零依赖，手写 JSON-RPC over stdio）。
 *
 * 由 weacon-agent spawn main claude 时经 `--mcp-config` 声明、claude 拉起为子进程。
 * 暴露 `dispatch_subagent` 与 `resume_subagent`，派发或续接后台子会话。
 *
 * 桥接语义（关键）：tool 调用本身在 MCP 协议层是同步阻塞的，但本 server **不等**
 * subagent 跑完 —— 它只 POST 到平台 /api/subagent/dispatch，平台同步返回 subagentId
 * 后本 tool 立即回 { subagentId, status:"dispatched" }。main agent 的这个 turn 正常结束，
 * 用户可继续对话。subagent 的结论稍后由平台作为一条新 user turn 注入 main chat。
 *
 * 归属信息全部走 env 注入（不由 main agent 的 tool 入参决定，防伪造）：
 *   WEACON_AGENT_LOCAL_URL      本机 resident Agent 地址
 *   WEACON_TASK_CONTEXT_TOKEN   绑定当前 Task/provider/Chat 的 opaque token
 * 入参只有业务参数：派发 { prompt, label?, provider? }，续聊 { subagentId, prompt, requestId? }。
 */

import process from 'node:process';
import readline from 'node:readline';

const PROTOCOL_VERSION = '2025-06-18';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

import { TOOL_DEFINITION, TOOL_NAME, dispatchSubagent, RESUME_TOOL_DEFINITION, RESUME_TOOL_NAME, resumeSubagent } from '../subagent-tool.js';

function write(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function replyResult(id: JsonRpcRequest['id'], result: unknown): void {
  write({ jsonrpc: '2.0', id, result });
}

function replyError(id: JsonRpcRequest['id'], code: number, message: string): void {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(request: JsonRpcRequest): Promise<void> {
  const { id, method, params } = request;
  switch (method) {
    case 'initialize':
      replyResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'weacon-subagent', version: '1.0.0' },
      });
      return;
    case 'notifications/initialized':
      return; // notification, no response
    case 'ping':
      replyResult(id, {});
      return;
    case 'tools/list':
      replyResult(id, { tools: [TOOL_DEFINITION, RESUME_TOOL_DEFINITION] });
      return;
    case 'tools/call': {
      const name = typeof params?.name === 'string' ? params.name : '';
      if (name !== TOOL_NAME && name !== RESUME_TOOL_NAME) {
        replyError(id, -32602, `Unknown tool: ${name}`);
        return;
      }
      const args = params?.arguments && typeof params.arguments === 'object'
        ? params.arguments as Record<string, unknown>
        : {};
      replyResult(id, await (name === RESUME_TOOL_NAME ? resumeSubagent(args) : dispatchSubagent(args)));
      return;
    }
    default:
      // Unknown method: only respond to requests (with id), ignore notifications.
      if (id !== undefined && id !== null) replyError(id, -32601, `Method not found: ${method}`);
  }
}

function main(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      return; // ignore non-JSON lines
    }
    void handle(request).catch((err) => {
      if (request.id !== undefined && request.id !== null) {
        replyError(request.id, -32603, err instanceof Error ? err.message : String(err));
      }
    });
  });
  rl.on('close', () => process.exit(0));
}

main();
