import { nativeClientMessageId, nativeUserItem, nativeUserTurns } from './message-attribution.js';
import { codexCanonicalVisuals, codexInlineVisuals } from './codex-user-visuals.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HistoryWorkerRequired, sessionRows, withSessionHistorySnapshot } from './session-history-jsonl.js';
import { codexSpawnTargets, trackCodexChildren } from '../codex-subagents.js';
import { resourcesRoot } from '../identity.js';
import { parseAppServerUserInput, type PendingAppServerUserInput } from '../app-server-user-input.js';
import { ATTACHMENT_PROMPT_MARKER } from './chat-attachment-prompt.js';
import { claudeHistoryRows } from './claude-history-rows.js';

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const SAFE_RESOURCE_ID = /^[A-Za-z0-9_-]{8,80}$/;
const CLAUDE_IMAGE_MARKER = '用户附带了以下图片。请先使用 Read 工具读取这些本地图片，再完成请求：\n';

function codexSubagentHistoryFile(sessionId: string, codexHome: string): string {
  assertSessionId(sessionId);
  return path.join(codexHome, 'weacon-subagents', `${sessionId}.jsonl`);
}

export function readCodexSubagentEvents(sessionId: string, codexHome: string): Record<string, unknown>[] {
  try {
    const file = codexSubagentHistoryFile(sessionId, codexHome);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return [];
    const events: Record<string, unknown>[] = [];
    for (const row of sessionRows(file)()) {
      if (!row.inheritedSnapshot && row.event && typeof row.event === 'object') {
        events.push(row.event as Record<string, unknown>);
      }
    }
    return events;
  } catch (error) {
    if (error instanceof HistoryWorkerRequired) throw error;
    return [];
  }
}

export function readCodexChildThreadIds(sessionId: string, codexHome: string): Set<string> {
  const children = new Set<string>();
  const events = readCodexSubagentEvents(sessionId, codexHome);
  // Nested spawn records may arrive before their parent's completed spawn.
  for (let pass = 0; pass < 32; pass++) {
    const size = children.size;
    for (const event of events) trackCodexChildren(sessionId, children, event);
    if (children.size === size) break;
  }
  return children;
}

/** Persist the app-server events that only exist on child threads for refresh/history replay. */
export function appendCodexSubagentHistoryEvent(
  sessionId: string,
  codexHome: string,
  event: Record<string, unknown>,
): void {
  try {
    const file = codexSubagentHistoryFile(sessionId, codexHome);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const line = `${JSON.stringify({ createdAt: new Date().toISOString(), event })}\n`;
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch {
    // History enrichment is best-effort and must never interrupt the live turn.
  }
}

export function cloneCodexSubagentHistory(
  sourceSessionId: string,
  targetSessionId: string,
  codexHome: string,
): void {
  const source = codexSubagentHistoryFile(sourceSessionId, codexHome);
  if (!fs.existsSync(source)) return;
  const target = codexSubagentHistoryFile(targetSessionId, codexHome);
  const stat = fs.lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('invalid subagent history');
  }
  // Inherited records remain visible history, never proof of live ownership.
  const contents = [...sessionRows(source)()].map((row) => JSON.stringify({
    ...JSON.parse(JSON.stringify(row).replaceAll(sourceSessionId, targetSessionId)),
    inheritedSnapshot: true,
  })).join('\n') + '\n';
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, contents, { mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function deleteCodexSubagentHistory(sessionId: string, codexHome: string): void {
  fs.rmSync(codexSubagentHistoryFile(sessionId, codexHome), { force: true });
}

interface HistoryResource {
  resourceId: string;
  chatId: string;
  kind: 'image' | 'file';
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  width?: number;
  height?: number;
  status: 'ready';
}

interface StoredHistoryResource extends HistoryResource {
  extension?: string;
}

export interface NativeHistoryEvent {
  action_id: string;
  type: 'started' | 'progress' | 'interaction-request' | 'interaction-resolved' | 'chat-failed';
  payload: Record<string, unknown>;
  created_at?: string;
}

export interface NativeSessionHistory {
  source: 'native-session';
  sessionId: string;
  sessionPath: string;
  events: NativeHistoryEvent[];
}

function claudeContextFile(sessionId: string, configDir: string): string {
  assertSessionId(sessionId);
  return path.join(configDir, 'weacon-context', `${sessionId}.json`);
}

export function readClaudeContextSnapshot(sessionId: string, configDir: string): Record<string, unknown> | null {
  const file = claudeContextFile(sessionId, configDir);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(raw) > 128 * 1024) return null;
    const snapshot = JSON.parse(raw) as unknown;
    if (!snapshot || typeof snapshot !== 'object') return null;
    const context = (snapshot as Record<string, unknown>).context_window;
    if (!context || typeof context !== 'object') return null;
    const usedPercentage = (context as Record<string, unknown>).used_percentage;
    return typeof usedPercentage === 'number' && Number.isFinite(usedPercentage)
      ? snapshot as Record<string, unknown>
      : null;
  } catch {
    // Ignore an incomplete or incompatible task-local probe snapshot.
    return null;
  }
}

export interface ClaudeContextSnapshot {
  context_window: {
    context_window_size: number;
    used_percentage: number;
    remaining_percentage: number;
    total_input_tokens: number;
  };
  source: 'context-command';
}

function tokenCount(value: string, suffix: string): number {
  const number = Number(value.replaceAll(',', ''));
  const multiplier = suffix.toLowerCase() === 'm' ? 1_000_000 : suffix.toLowerCase() === 'k' ? 1_000 : 1;
  return number * multiplier;
}

export function parseClaudeContextResult(stdout: string): ClaudeContextSnapshot | null {
  let result = stdout;
  try {
    const envelope = JSON.parse(stdout) as unknown;
    if (!envelope || typeof envelope !== 'object') return null;
    const value = (envelope as Record<string, unknown>).result;
    if (typeof value !== 'string') return null;
    result = value;
  } catch {
    return null;
  }
  const match = result.match(
    /\*\*Tokens:\*\*\s*([\d,.]+)\s*([kKmM]?)\s*\/\s*([\d,.]+)\s*([kKmM]?)\s*\(([\d.]+)%\)/,
  );
  if (!match) return null;
  const used = tokenCount(match[1], match[2]);
  const window = tokenCount(match[3], match[4]);
  const percent = Number(match[5]);
  if (!Number.isFinite(used) || !Number.isFinite(window) || !Number.isFinite(percent)
    || used < 0 || window <= 0 || percent < 0 || percent > 100) return null;
  return {
    context_window: {
      context_window_size: window,
      used_percentage: percent,
      remaining_percentage: 100 - percent,
      total_input_tokens: used,
    },
    source: 'context-command',
  };
}

export function writeClaudeContextSnapshot(
  sessionId: string,
  configDir: string,
  snapshot: ClaudeContextSnapshot | null,
): void {
  const file = claudeContextFile(sessionId, configDir);
  if (!snapshot) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function assertSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId)) throw new Error(`invalid sessionId: ${sessionId || '(empty)'}`);
}

export function responseMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      const record = part as Record<string, unknown>;
      return ['input_text', 'output_text', 'text'].includes(String(record.type ?? ''))
        ? String(record.text ?? '')
        : '';
    })
    .filter(Boolean)
    .join('\n');
}

function responseMessageResourcePaths(content: unknown): unknown[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    if (!part || typeof part !== 'object') return [];
    const record = part as Record<string, unknown>;
    if (!['localImage', 'local_image'].includes(String(record.type ?? ''))) return [];
    return [record.path];
  });
}

function isBootstrapMessageText(value: string): boolean {
  return (value.includes('<recommended_plugins>') && value.includes('<environment_context>'))
    || (value.startsWith('# AGENTS.md instructions for ') && value.includes('<INSTRUCTIONS>'));
}

export function fallbackMessageText(value: string): string {
  // Providers may persist their bootstrap instructions as a role=user item.
  // They are model context, not a user-authored chat turn.
  if (isBootstrapMessageText(value)) return '';
  return value;
}

function lowerBound(values: number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function historyMessageKey(type: string, text: string): string {
  return `${type}\0${createHash('sha256').update(text).digest('base64url')}`;
}

interface HistoryDuplicateIndexes {
  responseRows: Set<number>;
  mutationItems: Set<string>;
}

function historyDuplicateIndexes(rows: Iterable<Record<string, unknown>>): HistoryDuplicateIndexes {
  const eventTimes = new Map<string, number[]>();
  const eventPositions = new Map<string, Set<number>>();
  const responseCandidates: Array<{ index: number; key: string; at: number }> = [];
  const mutationCandidates: Array<{ key: string; itemKey: string; at: number }> = [];
  let rowIndex = 0;
  for (const row of rows) {
    const payload = row.payload && typeof row.payload === 'object'
      ? row.payload as Record<string, unknown>
      : null;
    if (row.type === 'event_msg' && payload && ['user_message', 'agent_message'].includes(String(payload.type ?? ''))) {
      const key = historyMessageKey(String(payload.type), String(payload.message ?? ''));
      const timestamp = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : Number.NaN;
      if (Number.isFinite(timestamp)) {
        const values = eventTimes.get(key) ?? [];
        values.push(timestamp);
        eventTimes.set(key, values);
      }
      const positions = eventPositions.get(key) ?? new Set<number>();
      positions.add(rowIndex);
      eventPositions.set(key, positions);
    } else if (row.type === 'response_item' && payload?.type === 'message' && ['user', 'assistant'].includes(String(payload.role ?? ''))) {
      const text = responseMessageText(payload.content);
      if (text) {
        const expectedType = payload.role === 'user' ? 'user_message' : 'agent_message';
        responseCandidates.push({
          index: rowIndex,
          key: historyMessageKey(expectedType, text),
          at: typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : Number.NaN,
        });
      }
    } else if (row.type === 'history_mutation' && payload?.operation === 'append' && Array.isArray(payload.items)) {
      const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : Number.NaN;
      if (Number.isFinite(at)) {
        for (const [itemIndex, value] of payload.items.entries()) {
          if (!value || typeof value !== 'object') continue;
          const item = value as Record<string, unknown>;
          if (item.type !== 'message' || !['user', 'assistant'].includes(String(item.role ?? ''))) continue;
          const text = responseMessageText(item.content);
          if (!text) continue;
          const expectedType = item.role === 'user' ? 'user_message' : 'agent_message';
          mutationCandidates.push({ key: historyMessageKey(expectedType, text), itemKey: `${rowIndex}:${itemIndex}`, at });
        }
      }
    }
    rowIndex += 1;
  }
  for (const values of eventTimes.values()) values.sort((left, right) => left - right);
  const responseRows = new Set<number>();
  for (const candidate of responseCandidates) {
    if (Number.isFinite(candidate.at)) {
      const values = eventTimes.get(candidate.key) ?? [];
      const match = values[lowerBound(values, candidate.at - 2_000)];
      if (match != null && match <= candidate.at + 2_000) responseRows.add(candidate.index);
    } else {
      const positions = eventPositions.get(candidate.key);
      if (positions?.has(candidate.index - 1) || positions?.has(candidate.index + 1)) responseRows.add(candidate.index);
    }
  }
  const mutationItems = new Set<string>();
  for (const candidate of mutationCandidates) {
    const values = eventTimes.get(candidate.key) ?? [];
    const match = values[lowerBound(values, candidate.at - 2_000)];
    if (match != null && match <= candidate.at + 2_000) mutationItems.add(candidate.itemKey);
  }
  return { responseRows, mutationItems };
}

function assertUnderRoot(root: string, file: string): string {
  const rootReal = fs.realpathSync(root);
  const fileReal = fs.realpathSync(file);
  if (!fileReal.startsWith(`${rootReal}${path.sep}`)) throw new Error('session path escapes its storage root');
  return fileReal;
}

function restoreResources(chatId: string | undefined, resourcePaths: unknown[], root: string): HistoryResource[] {
  if (!chatId || !SAFE_RESOURCE_ID.test(chatId) || !fs.existsSync(root)) return [];
  const chatDir = path.join(root, chatId);
  if (!fs.existsSync(chatDir)) return [];
  const rootReal = fs.realpathSync(root);
  const chatDirReal = fs.realpathSync(chatDir);
  if (path.dirname(chatDirReal) !== rootReal) return [];

  const resources: HistoryResource[] = [];
  const seen = new Set<string>();
  for (const value of resourcePaths) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || !fs.existsSync(value)) continue;
    const fileStat = fs.lstatSync(value);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;
    const fileReal = fs.realpathSync(value);
    if (path.dirname(fileReal) !== chatDirReal) continue;

    const extension = path.extname(fileReal).slice(1);
    const resourceId = path.basename(fileReal, path.extname(fileReal));
    if (!extension || !SAFE_RESOURCE_ID.test(resourceId) || seen.has(resourceId)) continue;
    const currentMetadataFile = path.join(chatDirReal, `${resourceId}.meta.json`);
    const legacyMetadataFile = path.join(chatDirReal, `${resourceId}.json`);
    const metadataFile = fs.existsSync(currentMetadataFile) ? currentMetadataFile : legacyMetadataFile;
    if (!fs.existsSync(metadataFile) || metadataFile === fileReal) continue;
    const metadataStat = fs.lstatSync(metadataFile);
    if (!metadataStat.isFile() || metadataStat.isSymbolicLink()) continue;
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8')) as StoredHistoryResource;
      if (
        metadata.resourceId !== resourceId
        || metadata.chatId !== chatId
        || (metadata.kind !== 'image' && metadata.kind !== 'file')
        || metadata.status !== 'ready'
        || metadata.extension !== extension
      ) continue;
      const { extension: _extension, ...descriptor } = metadata;
      resources.push(descriptor);
      seen.add(resourceId);
    } catch {
      // A missing or malformed sidecar makes only that historical image unavailable.
    }
  }
  return resources;
}

function attachmentText(value: string): { text: string; resourcePaths: string[] } | null {
  for (const marker of [ATTACHMENT_PROMPT_MARKER, CLAUDE_IMAGE_MARKER]) {
    const markerIndex = value.indexOf(marker);
    if (markerIndex < 0) continue;
    return {
      text: value.slice(0, markerIndex).replace(/\n\n$/, ''),
      resourcePaths: value.slice(markerIndex + marker.length)
        .split('\n')
        .map((line) => line.trim().replace(/^-\s*/, '').replace(/^.*?:\s+(\/.*)$/, '$1'))
        .filter(Boolean),
    };
  }
  return null;
}

function claudeUserTurn(message: Record<string, unknown>): { text: string; resourcePaths: string[] } | null {
  const content = Array.isArray(message.content) ? message.content : [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const text = (part as Record<string, unknown>).text;
    if (typeof text !== 'string') continue;
    const parsed = attachmentText(text);
    if (parsed) return parsed;
  }
  return null;
}

export function locateClaudeSessionFile(sessionId: string, configDir?: string): string | null {
  assertSessionId(sessionId);
  const root = path.join(configDir || process.env.WEACON_CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  if (!fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(root, entry.name, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) return assertUnderRoot(root, candidate);
  }
  return null;
}

export function locateCodexSessionFile(sessionId: string, codexHome?: string): string | null {
  assertSessionId(sessionId);
  const root = path.join(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  if (!fs.existsSync(root)) return null;
  const suffix = `-${sessionId}.jsonl`;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    for (const entry of fs.readdirSync(current.dir, { withFileTypes: true })) {
      const candidate = path.join(current.dir, entry.name);
      if (entry.isDirectory() && current.depth < 4) stack.push({ dir: candidate, depth: current.depth + 1 });
      else if (entry.isFile() && entry.name.endsWith(suffix)) return assertUnderRoot(root, candidate);
    }
  }
  return null;
}

export function locateTraexSessionFile(sessionId: string, traexHome?: string): string | null {
  assertSessionId(sessionId);
  const root = path.join(traexHome || process.env.TRAE_HOME || path.join(os.homedir(), '.trae'), 'cli', 'sessions');
  if (!fs.existsSync(root)) return null;
  const suffix = `-${sessionId}.jsonl`;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    for (const entry of fs.readdirSync(current.dir, { withFileTypes: true })) {
      const candidate = path.join(current.dir, entry.name);
      if (entry.isDirectory() && current.depth < 4) stack.push({ dir: candidate, depth: current.depth + 1 });
      else if (entry.isFile() && entry.name.endsWith(suffix)) return assertUnderRoot(root, candidate);
    }
  }
  return null;
}

function normalizedClaudeMessage(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  const message = value as Record<string, unknown>;
  const content = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content)
      ? message.content
      : [];
  return { ...message, content };
}

export function readClaudeSessionHistory(sessionId: string, configDir?: string, chatId?: string, resourceRoot = resourcesRoot()): NativeSessionHistory {
  return withSessionHistorySnapshot(() => readClaudeHistory(sessionId, configDir, chatId, resourceRoot));
}

function readClaudeHistory(sessionId: string, configDir: string | undefined, chatId: string | undefined, resourceRoot: string): NativeSessionHistory {
  const sessionPath = locateClaudeSessionFile(sessionId, configDir);
  if (!sessionPath) throw new Error(`Claude session file not found: ${sessionId}`);
  const actionId = `native-claude:${sessionId}`;
  let seq = 0;
  const events: NativeHistoryEvent[] = [];
  for (const row of claudeHistoryRows(sessionRows(sessionPath)())) {
    if (row.type === 'system' && (row.subtype === 'compact_boundary' || row.subtype === 'compact')) {
      events.push({
        action_id: actionId,
        type: 'progress',
        payload: { sessionId, seq: seq++, native: true, event: row },
        created_at: typeof row.timestamp === 'string' ? row.timestamp : undefined,
      });
      continue;
    }
    if (row.type === 'system' && row.subtype === 'local_command' && typeof row.content === 'string' && row.content.trim()) {
      events.push({
        action_id: actionId,
        type: 'progress',
        payload: {
          sessionId,
          seq: seq++,
          native: true,
          event: { type: 'system', subtype: 'local_command', content: row.content },
        },
        created_at: typeof row.timestamp === 'string' ? row.timestamp : undefined,
      });
      continue;
    }
    if (row.type !== 'user' && row.type !== 'assistant') continue;
    // Claude persists Task/Agent subagent internals in the same JSONL as
    // sidechain rows. The parent tool_use/tool_result already represents that
    // work in the main conversation; replaying sidechain messages as ordinary
    // bubbles would make the subagent appear to speak as the primary assistant.
    if (row.isSidechain === true) continue;
    const message = normalizedClaudeMessage(row.message);
    if (!message) continue;
    const userTurn = row.type === 'user' ? claudeUserTurn(message) : null;
    if (userTurn) {
      events.push({
        action_id: actionId,
        type: 'started',
        payload: {
          sessionId,
          seq: seq++,
          native: true,
          text: userTurn.text,
          ...(typeof row.uuid === 'string' ? { nativeMessageId: row.uuid, messageId: row.uuid } : {}),
          resources: restoreResources(chatId, userTurn.resourcePaths, resourceRoot),
        },
        created_at: typeof row.timestamp === 'string' ? row.timestamp : undefined,
      });
      continue;
    }
    events.push({
      action_id: actionId,
      type: 'progress',
      payload: {
        sessionId,
        seq: seq++,
        native: true,
        ...(row.type === 'user' && typeof row.uuid === 'string' ? { messageId: row.uuid } : {}),
        event: { type: row.type, ...(typeof row.uuid === 'string' ? { uuid: row.uuid, ...(row.type === 'user' ? { weaconMessageId: row.uuid } : {}) } : {}), message },
      },
      created_at: typeof row.timestamp === 'string' ? row.timestamp : undefined,
    });
  }
  // Claude Code 2.1.211+ stores each subagent transcript below the main
  // session. Preserve its parent_tool_use_id so Platform can rebuild the same
  // execution tree after a refresh.
  const subagentDir = path.join(path.dirname(sessionPath), sessionId, 'subagents');
  if (fs.existsSync(subagentDir)) {
    for (const entry of fs.readdirSync(subagentDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith('agent-') || !entry.name.endsWith('.jsonl')) continue;
      const childPath = assertUnderRoot(path.dirname(sessionPath), path.join(subagentDir, entry.name));
      for (const row of sessionRows(childPath)()) {
        if (row.type !== 'user' && row.type !== 'assistant') continue;
        const message = normalizedClaudeMessage(row.message);
        if (!message) continue;
        const parentToolUseId = row.parent_tool_use_id ?? row.parentToolUseID ?? row.parentToolUseId;
        if (typeof parentToolUseId !== 'string' || !parentToolUseId) continue;
        events.push({
          action_id: actionId,
          type: 'progress',
          payload: {
            sessionId,
            seq: seq++,
            native: true,
            event: { type: row.type, parent_tool_use_id: parentToolUseId, message },
          },
          created_at: typeof row.timestamp === 'string' ? row.timestamp : undefined,
        });
      }
    }
    events.sort((left, right) => String(left.created_at ?? '').localeCompare(String(right.created_at ?? '')));
  }
  const effectiveConfigDir = configDir || path.dirname(path.dirname(path.dirname(sessionPath)));
  const contextSnapshot = readClaudeContextSnapshot(sessionId, effectiveConfigDir);
  if (contextSnapshot) {
    const contextFile = claudeContextFile(sessionId, effectiveConfigDir);
    events.push({
      action_id: actionId,
      type: 'progress',
      payload: {
        sessionId,
        seq: seq++,
        native: true,
        event: {
          type: 'weacon_context',
          context_window: contextSnapshot.context_window,
        },
      },
      created_at: fs.statSync(contextFile).mtime.toISOString(),
    });
  }
  return { source: 'native-session', sessionId, sessionPath, events };
}

function codexItemEvent(row: Record<string, unknown>, seq: number): Record<string, unknown> | null {
  const payload = row.payload;
  if (!payload || typeof payload !== 'object') return null;
  const item = payload as Record<string, unknown>;
  const id = String(item.id ?? item.call_id ?? `native-${seq}`);
  if (item.type === 'compaction' || item.type === 'context_compaction') {
    return { method: 'item/completed', params: { item: { id, type: 'contextCompaction' } } };
  }
  if (item.type === 'message' && ['user', 'assistant'].includes(String(item.role ?? '')) && Array.isArray(item.content)) {
    const rawText = responseMessageText(item.content);
    const text = item.role === 'user' ? fallbackMessageText(rawText) : rawText;
    return {
      method: 'item/completed',
      params: {
        item: {
          id,
          type: item.role === 'user' ? 'userMessage' : 'agentMessage',
          ...(item.role === 'user' && typeof item.id === 'string' ? { nativeMessageId: item.id } : {}),
          role: item.role,
          text,
          content: item.content,
        },
      },
    };
  }
  if (item.type === 'custom_tool_call' || item.type === 'function_call') {
    return {
      method: 'item/completed',
      params: { item: { id, type: 'toolCall', name: item.name, input: item.input ?? item.arguments, status: item.status ?? 'completed' } },
    };
  }
  if (item.type === 'local_shell_call') {
    return {
      method: 'item/completed',
      params: { item: { id, type: 'commandExecution', command: item.command, status: item.status ?? 'completed' } },
    };
  }
  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary)
      ? item.summary.map((part) => typeof part === 'string' ? part : String((part as Record<string, unknown>)?.text ?? '')).filter(Boolean).join('\n')
      : '';
    if (!summary) return null;
    return { method: 'item/completed', params: { item: { id, type: 'reasoning', text: summary } } };
  }
  return null;
}

// Keep TraeX rollout interpretation provider-owned. Its schema currently
// resembles Codex, but future TraeX response items must evolve here without
// changing Codex history behavior.
function traexItemEvent(row: Record<string, unknown>, seq: number): Record<string, unknown> | null {
  const payload = row.payload;
  if (!payload || typeof payload !== 'object') return null;
  const item = payload as Record<string, unknown>;
  const id = String(item.id ?? item.call_id ?? `native-traex-${seq}`);
  if (item.type === 'compaction' || item.type === 'context_compaction') {
    return { method: 'item/completed', params: { item: { id, type: 'contextCompaction' } } };
  }
  if (item.type === 'message' && ['user', 'assistant'].includes(String(item.role ?? '')) && Array.isArray(item.content)) {
    const rawText = responseMessageText(item.content);
    const text = item.role === 'user' ? fallbackMessageText(rawText) : rawText;
    return {
      method: 'item/completed',
      params: {
        item: {
          id,
          type: item.role === 'user' ? 'userMessage' : 'agentMessage',
          role: item.role,
          text,
          content: item.content,
        },
      },
    };
  }
  if (item.type === 'custom_tool_call' || item.type === 'function_call') {
    return {
      method: 'item/completed',
      params: { item: { id, type: 'toolCall', name: item.name, input: item.input ?? item.arguments, status: item.status ?? 'completed' } },
    };
  }
  if (item.type === 'local_shell_call') {
    return {
      method: 'item/completed',
      params: { item: { id, type: 'commandExecution', command: item.command, status: item.status ?? 'completed' } },
    };
  }
  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary)
      ? item.summary.map((part) => typeof part === 'string' ? part : String((part as Record<string, unknown>)?.text ?? '')).filter(Boolean).join('\n')
      : '';
    if (!summary) return null;
    return { method: 'item/completed', params: { item: { id, type: 'reasoning', text: summary } } };
  }
  return null;
}

interface HistoryUserInputRequest {
  interaction: PendingAppServerUserInput;
  createdAt?: string;
}

function userInputCall(payload: Record<string, unknown>, sessionId: string, createdAt?: string): HistoryUserInputRequest | null {
  if (payload.type !== 'function_call' || payload.name !== 'request_user_input') return null;
  try {
    const args = typeof payload.arguments === 'string' ? JSON.parse(payload.arguments) : payload.arguments;
    const params = args && typeof args === 'object' ? args as Record<string, unknown> : {};
    const callId = String(payload.call_id ?? payload.id ?? 'request-user-input');
    const { rpcId: _rpcId, ...interaction } = parseAppServerUserInput(`history:${callId}`, {
      ...params,
      threadId: sessionId,
      itemId: callId,
    });
    return { interaction: { ...interaction, createdAt: createdAt ?? interaction.createdAt }, createdAt };
  } catch {
    return null;
  }
}

function userInputOutput(payload: Record<string, unknown>): { callId: string; answers: Record<string, string | string[]> } | null {
  if (payload.type !== 'function_call_output') return null;
  try {
    const parsed = typeof payload.output === 'string' ? JSON.parse(payload.output) : payload.output;
    const rawAnswers = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).answers : null;
    if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) return null;
    const answers: Record<string, string | string[]> = {};
    for (const [id, raw] of Object.entries(rawAnswers as Record<string, unknown>)) {
      const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).answers : raw;
      if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) answers[id] = value;
      else if (typeof value === 'string') answers[id] = value;
    }
    return { callId: String(payload.call_id ?? payload.id ?? ''), answers };
  } catch {
    return null;
  }
}

function hasCompleteUserInputAnswers(
  pending: HistoryUserInputRequest,
  answers: Record<string, string | string[]>,
): boolean {
  return pending.interaction.questions.every((question) => {
    const answer = answers[question.answerKey];
    return Array.isArray(answer)
      ? answer.some((value) => value.trim().length > 0)
      : typeof answer === 'string' && answer.trim().length > 0;
  });
}

function appendResolvedUserInput(
  events: NativeHistoryEvent[],
  pending: HistoryUserInputRequest,
  answers: Record<string, string | string[]>,
  actionId: string,
  sessionId: string,
  seq: number,
  resolvedAt?: string,
): number {
  events.push({
    action_id: actionId,
    type: 'interaction-request',
    payload: { sessionId, seq: seq++, native: true, interaction: pending.interaction },
    created_at: pending.createdAt,
  });
  events.push({
    action_id: actionId,
    type: 'interaction-resolved',
    payload: { sessionId, seq: seq++, native: true, requestId: pending.interaction.requestId, answers },
    created_at: resolvedAt,
  });
  return seq;
}

function tokenUsageEvent(sessionId: string, payload: Record<string, unknown>): Record<string, unknown> {
  const info = payload.info && typeof payload.info === 'object' ? payload.info as Record<string, unknown> : payload;
  const lastRaw = info.last_token_usage && typeof info.last_token_usage === 'object'
    ? info.last_token_usage as Record<string, unknown>
    : info.last;
  const totalRaw = info.total_token_usage && typeof info.total_token_usage === 'object'
    ? info.total_token_usage as Record<string, unknown>
    : info.total;
  const normalize = (value: unknown) => {
    const usage = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    return {
      inputTokens: usage.inputTokens ?? usage.input_tokens ?? 0,
      cachedInputTokens: usage.cachedInputTokens ?? usage.cached_input_tokens ?? 0,
      outputTokens: usage.outputTokens ?? usage.output_tokens ?? 0,
      reasoningOutputTokens: usage.reasoningOutputTokens ?? usage.reasoning_output_tokens ?? 0,
      totalTokens: usage.totalTokens ?? usage.total_tokens ?? 0,
    };
  };
  return {
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: sessionId,
      tokenUsage: {
        last: normalize(lastRaw),
        total: normalize(totalRaw),
        modelContextWindow: info.modelContextWindow ?? info.model_context_window ?? null,
      },
    },
  };
}

export function readCodexSessionHistory(sessionId: string, codexHome?: string, chatId?: string, resourceRoot = resourcesRoot()): NativeSessionHistory {
  return withSessionHistorySnapshot(() => readCodexHistory(sessionId, codexHome, chatId, resourceRoot));
}

function readCodexHistory(sessionId: string, codexHome: string | undefined, chatId: string | undefined, resourceRoot: string): NativeSessionHistory {
  const sessionPath = locateCodexSessionFile(sessionId, codexHome);
  if (!sessionPath) throw new Error(`Codex session file not found: ${sessionId}`);
  const actionId = `native-codex:${sessionId}`;
  let seq = 0;
  const events: NativeHistoryEvent[] = [];
  const pendingUserInputs = new Map<string, HistoryUserInputRequest>();
  const rows = sessionRows(sessionPath);
  const duplicateMessages = historyDuplicateIndexes(rows()).responseRows;
  const canonicalUserTurns = nativeUserTurns(rows());
  const canonicalVisuals = codexCanonicalVisuals(rows());
  let nativeTurnId: string | undefined;
  const emittedNativeUsers = new Set<string>();
  let rowIndex = 0;
  for (const row of rows()) {
    const currentRowIndex = rowIndex++;
    const timestamp = typeof row.timestamp === 'string' ? row.timestamp : undefined;
    const payload = row.payload && typeof row.payload === 'object' ? row.payload as Record<string, unknown> : null;
    if (row.type === 'event_msg' && payload?.type === 'task_started' && typeof payload.turn_id === 'string') nativeTurnId = payload.turn_id;
    if (row.type === 'turn_context' && typeof payload?.turn_id === 'string') nativeTurnId = payload.turn_id;
    const rowTurnId = typeof payload?.turn_id === 'string' ? payload.turn_id : nativeTurnId;
    const canonicalUser = row.type === 'event_msg' && payload?.type === 'item_completed' ? nativeUserItem(payload) : undefined;
    if (canonicalUser) {
      const id = String(canonicalUser.id);
      if (emittedNativeUsers.has(id)) continue;
      emittedNativeUsers.add(id);
      const rawText = responseMessageText(canonicalUser.content);
      if (isBootstrapMessageText(rawText)) continue;
      const parsed = attachmentText(rawText);
      const messageId = nativeClientMessageId(canonicalUser);
      const resources = restoreResources(chatId, [...responseMessageResourcePaths(canonicalUser.content), ...(parsed?.resourcePaths ?? [])], resourceRoot);
      events.push({
        action_id: actionId,
        type: 'started',
        payload: {
          sessionId, seq: seq++, native: true, nativeMessageId: id,
          ...(messageId ? { messageId } : {}),
          text: parsed?.text ?? fallbackMessageText(rawText),
          resources,
        },
        created_at: timestamp,
      });
      const visualContent = [...codexInlineVisuals(canonicalUser.content), ...(canonicalVisuals.byNativeId.get(id) ?? [])];
      if (visualContent.length) events.push({
        action_id: actionId,
        type: 'progress',
        payload: { sessionId, seq: seq++, native: true, nativeMessageId: id, resources,
          ...(messageId ? { messageId } : {}),
          event: { method: 'item/completed', params: { threadId: sessionId,
            item: { id, nativeMessageId: id, type: 'userMessage', role: 'user',
              ...(messageId ? { clientId: messageId } : {}),
              text: parsed?.text ?? fallbackMessageText(rawText), content: visualContent } } },
        },
        created_at: timestamp,
      });
      continue;
    }
    if (row.type === 'response_item' && payload?.type === 'message' && payload.role === 'user'
      && rowTurnId && canonicalUserTurns.has(rowTurnId)
      && !canonicalVisuals.matchedResponseRows.has(currentRowIndex)) {
      const visuals = codexInlineVisuals(payload.content);
      // Preserve unassociated native image bytes as an unattributed image
      // gallery, without another prompt, guessed sender or user-message ID.
      if (visuals.length) events.push({ action_id: actionId, type: 'progress',
        payload: { sessionId, seq: seq++, native: true,
          event: { type: 'user', message: { role: 'user', content: visuals } } }, created_at: timestamp });
    }
    if (rowTurnId && canonicalUserTurns.has(rowTurnId)
      && ((row.type === 'event_msg' && payload?.type === 'user_message')
        || (row.type === 'response_item' && payload?.type === 'message' && payload.role === 'user'))) continue;
    if (row.type === 'event_msg' && payload?.type === 'token_count') {
      events.push({
        action_id: actionId,
        type: 'progress',
        payload: {
          sessionId,
          seq: seq++,
          native: true,
          event: tokenUsageEvent(sessionId, payload),
        },
        created_at: timestamp,
      });
      continue;
    }
    if (row.type === 'event_msg' && payload?.type === 'user_message') {
      const imagePaths = Array.isArray(payload.local_images) ? payload.local_images : [];
      const parsed = attachmentText(String(payload.message ?? ''));
      events.push({
        action_id: actionId,
        type: 'started',
        payload: {
          sessionId,
          seq: seq++,
          native: true,
          text: parsed?.text ?? String(payload.message ?? ''),
          resources: restoreResources(chatId, [...imagePaths, ...(parsed?.resourcePaths ?? [])], resourceRoot),
        },
        created_at: timestamp,
      });
      continue;
    }
    if (row.type === 'event_msg' && payload?.type === 'agent_message') {
      const currentSeq = seq++;
      events.push({
        action_id: actionId,
        type: 'progress',
        payload: {
          sessionId,
          seq: currentSeq,
          native: true,
          event: {
            method: 'item/completed',
            params: { item: { id: `native-agent-${currentSeq}`, type: 'agentMessage', text: String(payload.message ?? '') } },
          },
        },
        created_at: timestamp,
      });
      continue;
    }
    if (row.type === 'event_msg' && payload?.type === 'item_completed') {
      const item = payload.item && typeof payload.item === 'object' ? payload.item as Record<string, unknown> : null;
      const itemType = String(item?.type ?? '').toLowerCase().replaceAll(/[_-]/g, '');
      if (item && itemType === 'imageview') {
        const currentSeq = seq++;
        events.push({
          action_id: actionId,
          type: 'progress',
          payload: {
            sessionId,
            seq: currentSeq,
            native: true,
            event: {
              method: 'item/completed',
              params: { threadId: String(payload.thread_id ?? sessionId), item },
            },
          },
          created_at: timestamp,
        });
        continue;
      }
    }
    if (row.type !== 'response_item') continue;
    if (payload) {
      const request = userInputCall(payload, sessionId, timestamp);
      if (request) {
        pendingUserInputs.set(request.interaction.toolUseId, request);
        continue;
      }
      const output = userInputOutput(payload);
      const pending = output && pendingUserInputs.get(output.callId);
      if (output && pending && hasCompleteUserInputAnswers(pending, output.answers)) {
        seq = appendResolvedUserInput(events, pending, output.answers, actionId, sessionId, seq, timestamp);
        pendingUserInputs.delete(output.callId);
        continue;
      }
    }
    const currentSeq = seq++;
    const event = codexItemEvent(row, currentSeq);
    if (!event) continue;
    const item = event.params && typeof event.params === 'object'
      ? (event.params as Record<string, unknown>).item
      : null;
    if (duplicateMessages.has(currentRowIndex) && item && typeof item === 'object') {
      const message = item as Record<string, unknown>;
      if (message.type === 'userMessage' || message.type === 'agentMessage') message.text = '';
    }
    events.push({
      action_id: actionId,
      type: 'progress',
      payload: { sessionId, seq: currentSeq, native: true, event },
      created_at: timestamp,
    });
  }
  // Child Codex threads have their own rollout files and are not discoverable
  // reliably from the encrypted spawn_agent arguments in the parent rollout.
  // Live streaming therefore records the parent spawn notification plus child
  // notifications in a small task-local sidecar and history merges them here.
  if (codexHome) {
    const sidecar = codexSubagentHistoryFile(sessionId, codexHome);
    if (fs.existsSync(sidecar)) {
      for (const row of sessionRows(sidecar)()) {
        const event = row.event && typeof row.event === 'object' ? row.event as Record<string, unknown> : null;
        if (!event) continue;
        events.push({
          action_id: actionId,
          type: 'progress',
          payload: { sessionId, seq: seq++, native: true, event },
          created_at: typeof row.createdAt === 'string' ? row.createdAt : undefined,
        });
      }
    }
    // Fill missing child output from native rollouts only when a captured spawn
    // proves ownership. A fork can contain inherited history: the spawn time is
    // the lower bound, so root messages are never replayed as child output.
    const children = readCodexChildThreadIds(sessionId, codexHome);
    const boundaries = new Map<string, string>();
    for (const row of events) {
      const event = row.payload.event as Record<string, unknown> | undefined;
      const params = event?.params as Record<string, unknown> | undefined;
      const item = params?.item as Record<string, unknown> | undefined;
      if (!item || !row.created_at) continue;
      for (const id of codexSpawnTargets(item)) {
        if (!boundaries.has(id)) boundaries.set(id, row.created_at);
      }
    }
    const identityOf = (event: Record<string, unknown>): string | undefined => {
      const params = event.params as Record<string, unknown> | undefined;
      const item = params?.item as Record<string, unknown> | undefined;
      const turn = params?.turn as Record<string, unknown> | undefined;
      if (event.method === 'item/completed' && item?.id) return JSON.stringify([params?.threadId, event.method, item.id]);
      if (['turn/started', 'turn/completed'].includes(String(event.method)) && turn?.id) return JSON.stringify([params?.threadId, event.method, turn.id]);
      return undefined;
    };
    const seen = new Set(events.flatMap((row) => {
      const identity = identityOf((row.payload.event ?? {}) as Record<string, unknown>);
      return identity ? [identity] : [];
    }));
    for (const id of [...children].slice(0, 128)) {
      const since = boundaries.get(id);
      if (!since || !Number.isFinite(Date.parse(since))) continue;
      try {
        const file = locateCodexSessionFile(id, codexHome);
        if (!file) continue;
        for (const row of sessionRows(file)()) {
          if (typeof row.timestamp !== 'string' || !Number.isFinite(Date.parse(row.timestamp)) || Date.parse(row.timestamp) < Date.parse(since)) continue;
          const payload = row.payload as Record<string, unknown> | undefined;
          if (row.type === 'event_msg' && ['task_started', 'task_complete', 'task_interrupted'].includes(String(payload?.type))) {
            const method = payload?.type === 'task_started' ? 'turn/started' : 'turn/completed';
            const event = { method, params: { threadId: id, turn: { id: payload?.turn_id, status: payload?.type === 'task_interrupted' ? 'interrupted' : method === 'turn/started' ? 'inProgress' : 'completed' } } };
            const identity = identityOf(event);
            if (identity && seen.has(identity)) continue;
            if (identity) seen.add(identity);
            events.push({ action_id: actionId, type: 'progress', payload: { sessionId, seq: seq++, native: true, event }, created_at: row.timestamp });
            continue;
          }
          if (row.type !== 'response_item') continue;
          const event = codexItemEvent(row, seq);
          const params = event?.params as Record<string, unknown> | undefined;
          const item = params?.item as Record<string, unknown> | undefined;
          if (!event || !params || !item || item.type === 'userMessage') continue;
          params.threadId = id;
          const identity = identityOf(event);
          if (identity && seen.has(identity)) continue;
          if (identity) seen.add(identity);
          events.push({ action_id: actionId, type: 'progress', payload: { sessionId, seq: seq++, native: true, event }, created_at: row.timestamp });
        }
      } catch (error) {
        if (error instanceof HistoryWorkerRequired) throw error;
        /* Missing or corrupt child histories do not hide the parent. */
      }
    }
    // All rows share the native action ID; the UI treats seq as authoritative.
    // Merge by recorded time before assigning seq, including late recovery rows.
    events.sort((a, b) => {
      const left = Date.parse(a.created_at ?? '');
      const right = Date.parse(b.created_at ?? '');
      return Number.isFinite(left) && Number.isFinite(right) ? left - right : 0;
    });
    events.forEach((row, index) => { row.payload.seq = index; });
  }
  return { source: 'native-session', sessionId, sessionPath, events };
}

export function readTraexSessionHistory(sessionId: string, traexHome?: string, chatId?: string, resourceRoot = resourcesRoot()): NativeSessionHistory {
  return withSessionHistorySnapshot(() => readTraexHistory(sessionId, traexHome, chatId, resourceRoot));
}

function readTraexHistory(sessionId: string, traexHome: string | undefined, chatId: string | undefined, resourceRoot: string): NativeSessionHistory {
  const sessionPath = locateTraexSessionFile(sessionId, traexHome);
  if (!sessionPath) throw new Error(`TraeX session file not found: ${sessionId}`);
  const actionId = `native-traex:${sessionId}`;
  let seq = 0;
  const events: NativeHistoryEvent[] = [];
  const pendingUserInputs = new Map<string, HistoryUserInputRequest>();
  const rows = sessionRows(sessionPath);
  const duplicateIndexes = historyDuplicateIndexes(rows());
  let rowIndex = 0;
  for (const row of rows()) {
    const currentRowIndex = rowIndex++;
    const timestamp = typeof row.timestamp === 'string' ? row.timestamp : undefined;
    const payload = row.payload && typeof row.payload === 'object' ? row.payload as Record<string, unknown> : null;
    if (row.type === 'event_msg' && payload?.type === 'token_count') {
      events.push({
        action_id: actionId,
        type: 'progress',
        payload: {
          sessionId,
          seq: seq++,
          native: true,
          event: tokenUsageEvent(sessionId, payload),
        },
        created_at: timestamp,
      });
      continue;
    }
    if (row.type === 'event_msg' && payload?.type === 'user_message') {
      const imagePaths = Array.isArray(payload.local_images) ? payload.local_images : [];
      const parsed = attachmentText(String(payload.message ?? ''));
      events.push({
        action_id: actionId,
        type: 'started',
        payload: {
          sessionId,
          seq: seq++,
          native: true,
          text: parsed?.text ?? String(payload.message ?? ''),
          resources: restoreResources(chatId, [...imagePaths, ...(parsed?.resourcePaths ?? [])], resourceRoot),
        },
        created_at: timestamp,
      });
      continue;
    }
    if (row.type === 'event_msg' && payload?.type === 'agent_message') {
      const currentSeq = seq++;
      events.push({
        action_id: actionId,
        type: 'progress',
        payload: {
          sessionId,
          seq: currentSeq,
          native: true,
          event: {
            method: 'item/completed',
            params: { item: { id: `native-traex-agent-${currentSeq}`, type: 'agentMessage', text: String(payload.message ?? '') } },
          },
        },
        created_at: timestamp,
      });
      continue;
    }
    // App-server sessions persist canonical turns as history mutations. Some
    // CLI sessions also emit legacy event_msg rows for the same turn.
    if (row.type === 'history_mutation' && payload?.operation === 'append' && Array.isArray(payload.items)) {
      for (const [itemIndex, value] of payload.items.entries()) {
        if (!value || typeof value !== 'object') continue;
        const item = value as Record<string, unknown>;
        if (duplicateIndexes.mutationItems.has(`${currentRowIndex}:${itemIndex}`)) continue;
        if (item.type === 'message' && item.role === 'user' && isBootstrapMessageText(responseMessageText(item.content))) continue;
        if (item.type === 'message' && item.role === 'user') {
          const rawText = responseMessageText(item.content);
          const parsed = attachmentText(rawText);
          events.push({
            action_id: actionId,
            type: 'started',
            payload: {
              sessionId,
              seq: seq++,
              native: true,
              text: parsed?.text ?? rawText,
              resources: restoreResources(
                chatId,
                [...responseMessageResourcePaths(item.content), ...(parsed?.resourcePaths ?? [])],
                resourceRoot,
              ),
            },
            created_at: timestamp,
          });
          continue;
        }
        const currentSeq = seq++;
        const event = traexItemEvent({ payload: item }, currentSeq);
        if (!event) continue;
        events.push({
          action_id: actionId,
          type: 'progress',
          payload: { sessionId, seq: currentSeq, native: true, event },
          created_at: timestamp,
        });
      }
      continue;
    }
    if (row.type !== 'response_item') continue;
    if (payload) {
      const request = userInputCall(payload, sessionId, timestamp);
      if (request) {
        pendingUserInputs.set(request.interaction.toolUseId, request);
        continue;
      }
      const output = userInputOutput(payload);
      const pending = output && pendingUserInputs.get(output.callId);
      if (output && pending && hasCompleteUserInputAnswers(pending, output.answers)) {
        seq = appendResolvedUserInput(events, pending, output.answers, actionId, sessionId, seq, timestamp);
        pendingUserInputs.delete(output.callId);
        continue;
      }
    }
    const currentSeq = seq++;
    const event = traexItemEvent(row, currentSeq);
    if (!event) continue;
    const item = event.params && typeof event.params === 'object'
      ? (event.params as Record<string, unknown>).item
      : null;
    if (duplicateIndexes.responseRows.has(currentRowIndex) && item && typeof item === 'object') {
      const message = item as Record<string, unknown>;
      if (message.type === 'userMessage' || message.type === 'agentMessage') message.text = '';
    }
    events.push({
      action_id: actionId,
      type: 'progress',
      payload: { sessionId, seq: currentSeq, native: true, event },
      created_at: timestamp,
    });
  }
  return { source: 'native-session', sessionId, sessionPath, events };
}
