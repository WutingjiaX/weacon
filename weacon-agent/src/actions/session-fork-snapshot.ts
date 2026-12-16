import crypto from 'node:crypto';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

type Row = Record<string, unknown>;
export type ForkProvider = 'claude-code' | 'codex' | 'traex' | 'pi';
export const FORK_TOOL_INTERRUPTED = 'Tool result unavailable at the fork snapshot boundary. This tool belongs to the source conversation and was not executed by this fork. Check the current workspace before deciding whether to retry.';

/** Pin the inode and byte range before yielding to the source writer. */
export function captureForkSource(file: string, maxBytes = Infinity) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size > maxBytes) throw new Error('invalid source session');
    return { fd, byteSize: stat.size, close: () => fs.closeSync(fd) };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/** Keep every complete event, including a valid final line without LF. Only an
 * incomplete tail may be dropped; corruption inside the prefix is an error. */
export async function rewriteForkSnapshot(
  source: ReturnType<typeof captureForkSource>,
  target: string,
  replacements: Array<[string, string]>,
  transform: (row: Row) => Row = (row) => row,
  finish: () => Row[] = () => [],
): Promise<void> {
  const output = await fs.promises.open(target, 'wx', 0o600);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let readBytes = 0;
  let rows = 0;
  const write = async (line: string) => {
    if (!line.trim()) return;
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid session event');
    let encoded = JSON.stringify(transform(value as Row));
    for (const [from, to] of replacements) encoded = encoded.replaceAll(from, to);
    await output.writeFile(`${encoded}\n`);
    rows++;
  };
  try {
    if (source.byteSize) {
      const input = fs.createReadStream('', { fd: source.fd, autoClose: false, start: 0, end: source.byteSize - 1, highWaterMark: 256 * 1024 });
      for await (const chunk of input) {
        readBytes += chunk.length;
        pending += decoder.write(chunk);
        let newline: number;
        while ((newline = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          await write(line);
        }
      }
    }
    if (readBytes !== source.byteSize) throw new Error('source session was truncated while forking');
    pending += decoder.end();
    if (pending.trim()) {
      let complete = false;
      try { JSON.parse(pending); complete = true; } catch { /* writer's unfinished final event */ }
      if (complete) await write(pending);
    }
    if (!rows && source.byteSize) throw new Error('source session has no complete events');
    for (const row of finish()) await write(JSON.stringify(row));
  } finally {
    await output.close();
  }
}

function record(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

/** Close outstanding tool calls in the COPY as interrupted, never execute them
 * or roll the entire active turn back. Completed tool results remain intact. */
export function forkToolBoundary(provider: ForkProvider, sessionId: string) {
  const pending = new Map<string, Row>();
  let parentId: unknown = null;
  let lastClaude: Row = {};
  let mutationHistory = false;
  let mutationVersion: unknown;
  let mutationTurn: unknown;
  let ordinal: number | undefined;
  const piNodes = new Map<string, { parent: unknown; calls: Row[]; results: string[]; compaction?: unknown }>();
  const visitItem = (item: Row) => {
    const type = String(item.type ?? '');
    const id = String(item.call_id ?? item.id ?? '');
    if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(type) && id) pending.set(id, item);
    if (['function_call_output', 'custom_tool_call_output'].includes(type)) pending.delete(id);
  };
  return {
    transform(row: Row) {
      if (typeof row.ordinal === 'number' && Number.isSafeInteger(row.ordinal)) ordinal = row.ordinal;
      if (provider === 'claude-code' && row.isSidechain !== true) {
        if (row.type === 'system' && row.subtype === 'compact_boundary') pending.clear();
        if (row.type === 'user' || row.type === 'assistant') {
          lastClaude = row;
          parentId = row.uuid ?? parentId;
          const message = record(row.message);
          for (const part of Array.isArray(message.content) ? message.content : []) {
            const item = record(part);
            if (item.type === 'tool_use' && typeof item.id === 'string') pending.set(item.id, item);
            if (item.type === 'tool_result') pending.delete(String(item.tool_use_id));
          }
        }
      } else if (provider === 'pi') {
        if (row.type === 'session') return row;
        const message = record(row.message);
        const calls: Row[] = [];
        if (row.type === 'message' && message.role === 'assistant') {
          for (const part of Array.isArray(message.content) ? message.content : []) {
            const item = record(part);
            if (item.type === 'toolCall' && typeof item.id === 'string') calls.push(item);
          }
        }
        if (typeof row.id === 'string') {
          parentId = row.id;
          piNodes.set(row.id, { parent: row.parentId, calls, results: message.role === 'toolResult' ? [String(message.toolCallId)] : [],
            ...(row.type === 'compaction' ? { compaction: row.firstKeptEntryId ?? null } : {}) });
        }
      } else if (provider === 'codex' || provider === 'traex') {
        if (row.type === 'compacted') pending.clear();
        if (row.type === 'response_item') visitItem(record(row.payload));
        const payload = record(row.payload);
        if (row.type === 'history_mutation' && payload.operation === 'append' && Array.isArray(payload.items)) {
          mutationHistory = true;
          mutationVersion = payload.version;
          mutationTurn = payload.turn_id;
          for (const item of payload.items) visitItem(record(item));
        }
      }
      return row;
    },
    finish(): Row[] {
      const timestamp = new Date().toISOString();
      if (provider === 'pi') {
        // Pi stores a tree, not a flat list. Abandoned branches must not add
        // orphaned results to the active branch. Follow the persisted leaf.
        const path: Array<[string, NonNullable<ReturnType<typeof piNodes.get>>]> = [];
        const seen = new Set<string>();
        let id = parentId;
        while (typeof id === 'string' && !seen.has(id)) {
          seen.add(id);
          const node = piNodes.get(id);
          if (!node) break;
          path.push([id, node]);
          id = node.parent;
        }
        path.reverse();
        let compact = -1;
        for (let index = path.length - 1; index >= 0; index--) {
          if (Object.hasOwn(path[index][1], 'compaction')) { compact = index; break; }
        }
        const firstKept = compact < 0 ? -1 : path.findIndex(([id]) => id === path[compact][1].compaction);
        const active = compact < 0 ? path : [...(firstKept >= 0 ? path.slice(firstKept, compact) : []), ...path.slice(compact + 1)];
        for (const [, node] of active) {
          for (const item of node.calls) pending.set(String(item.id), item);
          for (const result of node.results) pending.delete(result);
        }
      }
      if (!pending.size) return [];
      if (provider === 'claude-code') {
        return [{
          ...lastClaude, type: 'user', uuid: crypto.randomUUID(), parentUuid: parentId, sessionId, timestamp,
          message: { role: 'user', content: [...pending.keys()].map((id) => ({ type: 'tool_result', tool_use_id: id, content: FORK_TOOL_INTERRUPTED, is_error: true })) },
        }];
      }
      if (provider === 'pi') {
        return [...pending].map(([id, item]) => {
          const row = { type: 'message', id: crypto.randomUUID().slice(0, 8), parentId, timestamp,
            message: { role: 'toolResult', toolCallId: id, toolName: item.name, content: [{ type: 'text', text: FORK_TOOL_INTERRUPTED }], isError: true, timestamp: Date.now() } };
          parentId = row.id;
          return row;
        });
      }
      const items = [...pending].map(([id, item]) => ({
        type: item.type === 'custom_tool_call' ? 'custom_tool_call_output' : 'function_call_output',
        call_id: id, output: FORK_TOOL_INTERRUPTED,
      }));
      const rows: Row[] = mutationHistory
        ? [{ type: 'history_mutation', timestamp, payload: { version: mutationVersion ?? 1, commit_id: crypto.randomUUID(), turn_id: mutationTurn, operation: 'append', items } }]
        : items.map((payload) => ({ type: 'response_item', timestamp, payload }));
      // New Codex rollouts use paginated ordinal records. Every appended record
      // must continue that sequence or native thread/resume refuses the file.
      if (ordinal !== undefined) for (const row of rows) row.ordinal = ++ordinal;
      return rows;
    },
  };
}
