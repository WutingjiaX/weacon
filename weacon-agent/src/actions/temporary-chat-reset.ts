import fs from 'node:fs';
import { stopJournaledTemporaryProcesses } from './temporary-chat-processes.js';
import path from 'node:path';
import { resourcesRoot, tasksRoot, ensureChatSessionsRoot } from '../identity.js';
import { cleanupChatUserReferences } from './user-session-references.js';
import { cleanupBotContextDownloads, forgetBotContext } from '../bot-context-runtime.js';
import { revokeChatTaskContexts } from '../task-context.js';
import { listTemporaryChats, tombstoneTemporaryMain, temporaryMainDeleted, drainTemporaryChatActions, readTemporaryChat, temporaryChatRoot, writeTemporaryChat, type TemporaryChatManifest } from './temporary-chat.js';
import type { ActionResult } from './index.js';

const resets = new Map<string, Promise<ActionResult>>();
function id(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error(`invalid ${name}`);
  return value;
}
function resetIdentity(payload: Record<string, unknown>): TemporaryChatManifest {
  if (!['linux', 'darwin'].includes(process.platform)) throw new Error('temporary chat requires Linux or macOS process isolation');
  const taskId = id(payload.taskId, 'taskId');
  const chatId = id(payload.chatId, 'chatId');
  const requestId = id(payload.requestId, 'requestId');
  const generation = (payload.temporaryChat as Record<string, unknown> | undefined)?.generation;
  if (!Number.isSafeInteger(generation) || Number(generation) < 1) throw new Error('invalid temporary generation');
  if (!['claude-code', 'codex', 'traex', 'pi', 'dsh'].includes(String(payload.provider))) throw new Error('unsupported temporary provider');
  const input = payload.temporaryChat as Record<string, unknown>;
  const mainChatId = input.mainChatId === undefined ? undefined : id(input.mainChatId, 'mainChatId');
  if (mainChatId === chatId) throw new Error('temporary Chat must differ from main Chat');
  const previousChatId = payload.previousChatId === undefined ? undefined : id(payload.previousChatId, 'previousChatId');
  const previousGeneration = payload.previousGeneration;
  if (previousGeneration !== undefined && (!Number.isSafeInteger(previousGeneration) || Number(previousGeneration) < 1)) throw new Error('invalid previousGeneration');
  return { version: 1, taskId, chatId, generation: Number(generation), requestId, provider: payload.provider as TemporaryChatManifest['provider'], mainChatId,
    state: 'resetting', retiredChatIds: [], ...(previousChatId ? { previousChatId } : {}),
    ...(previousGeneration !== undefined ? { previousGeneration: Number(previousGeneration) } : {}) };
}
export function resetTemporaryChat(payload: Record<string, unknown>): Promise<ActionResult> {
  try {
    const target = resetIdentity(payload);
    const prior = resets.get(JSON.stringify([target.taskId, target.mainChatId ?? null])) ?? Promise.resolve({ ok: true, type: 'chat-session-transfer' });
    const next = prior.catch(() => ({ ok: false, type: 'chat-session-transfer' })).then(() => reset(target));
    resets.set(JSON.stringify([target.taskId, target.mainChatId ?? null]), next);
    void next.finally(() => { if (resets.get(JSON.stringify([target.taskId, target.mainChatId ?? null])) === next) resets.delete(JSON.stringify([target.taskId, target.mainChatId ?? null])); }).catch(() => {});
    return next;
  } catch (error) { return Promise.resolve(failure(error)); }
}
function failure(error: unknown): ActionResult {
  return { ok: false, type: 'chat-session-transfer', error: error instanceof Error ? error.message : String(error) };
}
async function reset(target: TemporaryChatManifest): Promise<ActionResult> {
  try {
    const { assertTemporaryTaskWritable } = await import('./tasks.js');
    assertTemporaryTaskWritable(target.taskId);
    if (temporaryMainDeleted(target.taskId, target.mainChatId)) throw new Error('main Chat has been deleted');
    const existing = readTemporaryChat(target.taskId, target.mainChatId);
    if (existing?.requestId === target.requestId) {
      if (['chatId', 'mainChatId', 'generation', 'provider', 'previousChatId', 'previousGeneration'].some((key) => existing[key as keyof TemporaryChatManifest] !== target[key as keyof TemporaryChatManifest])) throw new Error('temporary reset requestId payload mismatch');
      if (existing.state === 'ready') return success(existing);
      target = existing;
    } else if (existing) {
      if (existing.state !== 'ready') throw new Error('temporary reset is incomplete; retry its original requestId');
      if (target.previousChatId !== existing.chatId || target.previousGeneration !== existing.generation
        || target.generation !== existing.generation + 1 || target.chatId === existing.chatId
        || existing.retiredChatIds.includes(target.chatId)) throw new Error('temporary reset generation conflict');
      target.retiredChatIds = [...existing.retiredChatIds, existing.chatId];
    } else if (target.generation !== 1 || target.previousChatId || target.previousGeneration) {
      throw new Error('temporary reset requires the initial generation');
    }
    // Durable fence precedes every await; accepted delayed setup cannot reopen old storage.
    writeTemporaryChat(target);
    if (target.previousChatId) {
      await drainTemporaryChatActions(target.taskId, target.previousChatId);
      const { stopTemporaryChatRuntime } = await import('./tasks.js');
      await stopTemporaryChatRuntime(target.taskId, target.previousChatId);
      await stopJournaledTemporaryProcesses(target.taskId, target.mainChatId);
      cleanupTemporaryResources(target.taskId, target.previousChatId);
    }
    if (!target.previousChatId) await stopJournaledTemporaryProcesses(target.taskId, target.mainChatId);
    fs.rmSync(path.join(temporaryChatRoot(target.taskId, target.mainChatId), 'current'), { recursive: true, force: true });
    assertTemporaryTaskWritable(target.taskId);
    if (temporaryMainDeleted(target.taskId, target.mainChatId)) throw new Error('main Chat has been deleted');
    target.state = 'ready';
    writeTemporaryChat(target);
    return success(target);
  } catch (error) { return failure(error); }
}
function success(manifest: TemporaryChatManifest): ActionResult {
  return { ok: true, type: 'chat-session-transfer', result: { chatId: manifest.chatId, generation: manifest.generation, reset: true, ...(manifest.mainChatId ? { mainChatId: manifest.mainChatId } : {}) } };
}

/** Parent deletion is terminal, including resets accepted before deletion. */
export async function deleteMainTemporaryChat(taskId: string, mainChatId: string): Promise<void> {
  tombstoneTemporaryMain(taskId, mainChatId);
  const key = JSON.stringify([taskId, mainChatId]);
  await resets.get(key)?.catch(() => {});
  const manifest = readTemporaryChat(taskId, mainChatId);
  if (manifest) {
    writeTemporaryChat({ ...manifest, state: 'resetting' });
    const { stopTemporaryChatRuntime } = await import('./tasks.js');
    for (const chatId of new Set([manifest.chatId, manifest.previousChatId].filter((value): value is string => Boolean(value)))) {
      await drainTemporaryChatActions(taskId, chatId);
      await stopTemporaryChatRuntime(taskId, chatId);
      cleanupTemporaryResources(taskId, chatId);
    }
  }
  await stopJournaledTemporaryProcesses(taskId, mainChatId);
  fs.rmSync(temporaryChatRoot(taskId, mainChatId), { recursive: true, force: true });
}
export async function stopAllTemporaryProcesses(taskId: string): Promise<void> {
  for (const manifest of listTemporaryChats(taskId)) await stopJournaledTemporaryProcesses(taskId, manifest.mainChatId);
}

function cleanupTemporaryResources(taskId: string, chatId: string): void {
  revokeChatTaskContexts(taskId, chatId);
  forgetBotContext(taskId, chatId);
  cleanupChatUserReferences(taskId, chatId);
  cleanupBotContextDownloads(taskId, chatId);
  const taskRoot = path.join(tasksRoot(), taskId);
  for (const file of [
    path.join(resourcesRoot(), chatId), path.join(ensureChatSessionsRoot(), chatId),
    path.join(taskRoot, 'message-deliveries', chatId), path.join(taskRoot, `subagent-mcp.${chatId}.json`),
    path.join(taskRoot, 'sessions', 'claude', 'interactions', `${chatId}.json`),
    ...['claude-code', 'codex', 'traex', 'pi', 'dsh'].map((provider) => path.join(taskRoot, 'sessions', 'weacon-prompts', `${provider}-${chatId}.json`)),
  ]) fs.rmSync(file, { recursive: true, force: true });
}
