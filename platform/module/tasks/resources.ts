import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { dispatchAction } from '../agents/registry';
import {
  executeWeacon as execute,
  queryWeaconRows as query,
  queryOneWeaconRow as queryOne,
} from '../rds';
import { getChat, getTaskForChatOwner } from './registry';
import { chatResourceImportPathPayload, resolveChatResourceCwd } from './resource-path';

export const CHAT_RESOURCE_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_RESOURCE_MAX_COUNT = 4;
const ACTION_CHUNK_BYTES = 768 * 1024;

export interface ChatResourceRow {
  id: number;
  resource_id: string;
  owner_sso_id: string;
  agent_id: string;
  task_id: string;
  chat_id: string;
  kind: 'image' | 'file';
  original_name: string;
  media_type: string;
  byte_size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  status: 'uploading' | 'ready' | 'failed' | 'deleted';
  used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicChatResource {
  resourceId: string;
  kind: 'image' | 'file';
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  width?: number;
  height?: number;
  status: string;
}

export interface ChatResourceUpload {
  bytes: Buffer;
  fileName: string;
  mimeType?: string;
}

function publicResource(row: ChatResourceRow): PublicChatResource {
  return {
    resourceId: row.resource_id,
    kind: row.kind,
    fileName: row.original_name,
    mimeType: row.media_type,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    width: row.width ?? undefined,
    height: row.height ?? undefined,
    status: row.status,
  };
}

function actionBody(dispatch: Awaited<ReturnType<typeof dispatchAction>>): Record<string, unknown> {
  const body = (dispatch.body ?? {}) as Record<string, unknown>;
  if (!dispatch.ok || body.ok !== true) throw new Error(String(body.error ?? `DevBox resource action failed (status ${dispatch.status})`));
  return (body.result ?? {}) as Record<string, unknown>;
}

async function resourceAction(agentId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return actionBody(await dispatchAction(agentId, { type: 'chat-resource', payload }, { timeoutMs: 120_000 }));
}

export async function uploadChatResourceBytes(
  ssoId: string,
  chatId: string,
  upload: ChatResourceUpload,
): Promise<PublicChatResource> {
  const chat = await getChat(ssoId, chatId);
  if (!chat) throw new Error('chat not found');
  const task = await getTaskForChatOwner(ssoId, chat.task_id);
  if (!task) throw new Error('task not found');
  if (upload.bytes.length <= 0 || upload.bytes.length > CHAT_RESOURCE_MAX_BYTES) {
    throw new Error('attachment must be between 1 byte and 10 MB');
  }

  const bytes = upload.bytes;
  const resourceId = randomUUID();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const fileName = upload.fileName.slice(0, 255) || 'attachment';
  const mimeType = upload.mimeType || 'application/octet-stream';
  await execute(
    `INSERT INTO weacon_chat_resources
       (resource_id, owner_sso_id, agent_id, task_id, chat_id, kind, original_name, media_type, byte_size, sha256, status)
     VALUES (?, ?, ?, ?, ?, 'file', ?, ?, ?, ?, 'uploading')`,
    [resourceId, ssoId, task.agent_id, task.task_id, chatId, fileName, mimeType, bytes.length, sha256],
  );

  try {
    await resourceAction(task.agent_id, { operation: 'upload-init', resourceId, chatId, fileName, mimeType, byteSize: bytes.length, sha256 });
    for (let offset = 0; offset < bytes.length; offset += ACTION_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + ACTION_CHUNK_BYTES));
      await resourceAction(task.agent_id, { operation: 'upload-chunk', resourceId, chatId, offset, dataBase64: chunk.toString('base64') });
    }
    const completed = await resourceAction(task.agent_id, { operation: 'upload-complete', resourceId, chatId });
    const width = Number(completed.width) || null;
    const height = Number(completed.height) || null;
    const mediaType = String(completed.mimeType ?? mimeType);
    const kind = completed.kind === 'image' ? 'image' : 'file';
    await execute(
      `UPDATE weacon_chat_resources SET status = 'ready', kind = ?, media_type = ?, width = ?, height = ? WHERE resource_id = ?`,
      [kind, mediaType, width, height, resourceId],
    );
  } catch (err) {
    await execute("UPDATE weacon_chat_resources SET status = 'failed' WHERE resource_id = ?", [resourceId]);
    throw err;
  }
  const row = await getOwnedChatResource(ssoId, chatId, resourceId);
  if (!row) throw new Error('uploaded resource metadata missing');
  return publicResource(row);
}

export async function uploadChatResource(ssoId: string, chatId: string, file: File): Promise<PublicChatResource> {
  return uploadChatResourceBytes(ssoId, chatId, {
    bytes: Buffer.from(await file.arrayBuffer()),
    fileName: file.name,
    mimeType: file.type,
  });
}

export async function importLocalChatResource(
	ssoId: string,
	chatId: string,
	imagePath: string,
	resourceId = randomUUID(),
): Promise<PublicChatResource> {
	const chat = await getChat(ssoId, chatId);
	if (!chat) throw new Error('chat not found');
	const task = await getTaskForChatOwner(ssoId, chat.task_id);
	if (!task) throw new Error('task not found');
	const relativeCwd = resolveChatResourceCwd(task.repos, chat.settings_json);
	const imported = await resourceAction(task.agent_id, {
		operation: 'import-local', resourceId, chatId, taskId: task.task_id,
		...chatResourceImportPathPayload(imagePath), relativeCwd,
	});
	if (imported.kind !== 'image') throw new Error('local output is not an image');
	try {
		await execute(
			`INSERT INTO weacon_chat_resources
			   (resource_id, owner_sso_id, agent_id, task_id, chat_id, kind, original_name, media_type,
			    byte_size, sha256, width, height, status, used_at)
			 VALUES (?, ?, ?, ?, ?, 'image', ?, ?, ?, ?, ?, ?, 'ready', CURRENT_TIMESTAMP)`,
			[resourceId, ssoId, task.agent_id, task.task_id, chatId, String(imported.fileName),
				String(imported.mimeType), Number(imported.byteSize), String(imported.sha256),
				Number(imported.width) || null, Number(imported.height) || null],
		);
	} catch (error) {
		await resourceAction(task.agent_id, { operation: 'delete', resourceId, chatId }).catch(() => undefined);
		throw error;
	}
	const row = await getOwnedChatResource(ssoId, chatId, resourceId);
	if (!row) throw new Error('imported resource metadata missing');
	return publicResource(row);
}

export function getOwnedChatResource(ssoId: string, chatId: string, resourceId: string): Promise<ChatResourceRow | null> {
  return queryOne<ChatResourceRow>(
    'SELECT * FROM weacon_chat_resources WHERE resource_id = ? AND chat_id = ? AND owner_sso_id = ?',
    [resourceId, chatId, ssoId],
  );
}

export async function resolveReadyResources(ssoId: string, chatId: string, resourceIds: string[]): Promise<PublicChatResource[]> {
  const unique = [...new Set(resourceIds.map((id) => String(id).trim()).filter(Boolean))];
  if (unique.length > CHAT_RESOURCE_MAX_COUNT) throw new Error(`at most ${CHAT_RESOURCE_MAX_COUNT} attachments are allowed per turn`);
  if (unique.length === 0) return [];
  const placeholders = unique.map(() => '?').join(',');
  const rows = await query<ChatResourceRow>(
    `SELECT * FROM weacon_chat_resources WHERE owner_sso_id = ? AND chat_id = ? AND resource_id IN (${placeholders})`,
    [ssoId, chatId, ...unique],
  );
  const byId = new Map(rows.map((row) => [row.resource_id, row]));
  return unique.map((id) => {
    const row = byId.get(id);
    if (!row) throw new Error(`chat resource not found: ${id}`);
    if (row.status !== 'ready') throw new Error(`chat resource not ready: ${id}`);
    return publicResource(row);
  });
}

export async function markResourcesUsed(resourceIds: string[]): Promise<void> {
  if (resourceIds.length === 0) return;
  const placeholders = resourceIds.map(() => '?').join(',');
  await execute(`UPDATE weacon_chat_resources SET used_at = CURRENT_TIMESTAMP WHERE resource_id IN (${placeholders})`, resourceIds);
}

export async function readChatResource(ssoId: string, chatId: string, resourceId: string): Promise<{ row: ChatResourceRow; bytes: Buffer }> {
  const row = await getOwnedChatResource(ssoId, chatId, resourceId);
  if (!row || row.status !== 'ready') throw new Error('resource not found');
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < Number(row.byte_size)) {
    const result = await resourceAction(row.agent_id, { operation: 'read', chatId, resourceId, offset, length: ACTION_CHUNK_BYTES });
    const part = Buffer.from(String(result.dataBase64 ?? ''), 'base64');
    if (!part.length) throw new Error('DevBox returned an empty resource chunk');
    parts.push(part);
    offset += part.length;
  }
  return { row, bytes: Buffer.concat(parts, Number(row.byte_size)) };
}

export async function deleteChatResource(ssoId: string, chatId: string, resourceId: string): Promise<boolean> {
  const row = await getOwnedChatResource(ssoId, chatId, resourceId);
  if (!row) return false;
  if (row.used_at) throw new Error('resource-in-use');
  await resourceAction(row.agent_id, { operation: 'delete', chatId, resourceId });
  await execute("UPDATE weacon_chat_resources SET status = 'deleted' WHERE resource_id = ?", [resourceId]);
  return true;
}

/** Reuse bounded resource read/upload with stable IDs in the receiving Chat. */
export async function copyAgentChatAttachments(
  ownerSsoId: string,
  sourceChatId: string,
  targetChatId: string,
  sourceResourceIds: string[],
  destination?: { ownerSsoId: string; agentId: string; taskId: string },
): Promise<PublicChatResource[]> {
  const resources = await resolveReadyResources(ownerSsoId, sourceChatId, sourceResourceIds);
  const copied: PublicChatResource[] = [];
  for (const resource of resources) {
    const source = await getOwnedChatResource(ownerSsoId, sourceChatId, resource.resourceId);
    if (!source || source.status !== 'ready') throw new Error('Agent 派发附件不可用');
    const resourceId = createHash('sha256').update(`${targetChatId}:${resource.resourceId}`).digest('hex').slice(0, 40);
    const target = { chatId: targetChatId, resourceId };
    const targetAgentId = destination?.agentId ?? source.agent_id;
    const targetOwner = destination?.ownerSsoId ?? ownerSsoId;
    const initialized = await resourceAction(targetAgentId, {
      operation: 'upload-init', ...target, fileName: source.original_name, mimeType: source.media_type,
      byteSize: Number(source.byte_size), sha256: source.sha256,
    });
    let offset = Number(initialized.nextOffset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > Number(source.byte_size)) throw new Error('Agent 派发附件偏移无效');
    while (offset < Number(source.byte_size)) {
      const chunk = await resourceAction(source.agent_id, { operation: 'read', chatId: sourceChatId,
        resourceId: source.resource_id, offset, length: ACTION_CHUNK_BYTES });
      const uploaded = await resourceAction(targetAgentId, { operation: 'upload-chunk', ...target, offset, dataBase64: chunk.dataBase64 });
      const next = Number(uploaded.nextOffset);
      if (!Number.isSafeInteger(next) || next <= offset || next > Number(source.byte_size)) throw new Error('Agent 派发附件未写入');
      offset = next;
    }
    await resourceAction(targetAgentId, { operation: 'upload-complete', ...target });
    await execute(
      `INSERT INTO weacon_chat_resources
        (resource_id, owner_sso_id, agent_id, task_id, chat_id, kind, original_name, media_type, byte_size, sha256, width, height, status, used_at)
        SELECT ?, ?, ?, ?, ?, kind, original_name, media_type, byte_size, sha256, width, height, status, CURRENT_TIMESTAMP
          FROM weacon_chat_resources WHERE resource_id = ? AND chat_id = ? AND owner_sso_id = ? AND status = 'ready'
        ON DUPLICATE KEY UPDATE resource_id = resource_id`,
      [resourceId, targetOwner, targetAgentId, destination?.taskId ?? source.task_id, targetChatId, source.resource_id, sourceChatId, ownerSsoId],
    );
    const row = await getOwnedChatResource(targetOwner, targetChatId, resourceId);
    if (!row || row.sha256 !== source.sha256 || row.status !== 'ready') throw new Error('Agent 派发附件引用未保存');
    copied.push(publicResource(row));
  }
  return copied;
}
