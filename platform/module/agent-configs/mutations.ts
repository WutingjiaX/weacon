import 'server-only';
import { createHash } from 'node:crypto';
import type { SessionIdentity } from '../auth';
import type { WeaconTransaction } from '../rds';
import { UserAgentConfigError, agentAssetFiles } from './files';
import type { AgentConfig } from './types';
import { sameBoundWorkspace } from './types';

export async function recordConfigChange(tx: WeaconTransaction, actor: SessionIdentity, operation: string,
  config: AgentConfig, before?: AgentConfig, sourceChatId?: string): Promise<void> {
  const files = (value?: AgentConfig) => new Map<string, string>(value ? [['AGENTS.md', value.agentsMd], ...agentAssetFiles(value).map((file): [string, string] => [file.path, JSON.stringify([file.encoding, file.content])])] : []);
  const oldFiles = files(before), newFiles = operation === 'delete' || operation === 'unlink' ? new Map<string, string>() : files(config);
  const changedPaths = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].filter((key) => oldFiles.get(key) !== newFiles.get(key));
  if (!before || before.name !== config.name) changedPaths.push('name');
  if (before && before.description !== config.description) changedPaths.push('description');
  if (before && before.defaultProvider !== config.defaultProvider) changedPaths.push('defaultProvider');
  if (before?.repositoryTemplate?.id !== config.repositoryTemplate?.id) changedPaths.push('repositoryTemplate');
  if (JSON.stringify(before?.devboxIds ?? []) !== JSON.stringify(config.devboxIds ?? [])) changedPaths.push('devboxIds');
  if (!sameBoundWorkspace(before?.boundWorkspace, config.boundWorkspace)) changedPaths.push('boundWorkspace');
  await tx.execute(
    `INSERT INTO weacon_agent_config_changes (scope, config_id, team_id, actor_sso_id, operation, version, changed_paths, source_chat_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [config.scope, config.id, config.teamId ?? null, actor.ssoId, operation, config.version, JSON.stringify(changedPaths), sourceChatId ?? null],
  );
}

/** Reservation, configuration creation and request receipt commit together. Receipts contain no file bodies or share secrets. */
export async function configCreateRequest(tx: WeaconTransaction, actor: SessionIdentity, requestId: unknown, input: unknown,
  create: () => Promise<AgentConfig>, read: (id: number) => Promise<AgentConfig>): Promise<AgentConfig> {
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) {
    throw new UserAgentConfigError('创建或导入必须提供 requestId（1–64 个字母、数字、下划线或连字符）');
  }
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  await tx.execute(
    `INSERT INTO weacon_agent_config_requests (actor_sso_id, request_id, input_hash)
     VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE request_id = request_id`, [actor.ssoId, requestId, hash],
  );
  const row = await tx.queryOne<{ input_hash: string; result_json: string | { id: number } | null }>(
    'SELECT input_hash, result_json FROM weacon_agent_config_requests WHERE actor_sso_id = ? AND request_id = ? FOR UPDATE',
    [actor.ssoId, requestId],
  );
  if (!row || row.input_hash !== hash) throw new UserAgentConfigError('requestId 已用于不同操作', 409, 'REQUEST_CONFLICT');
  if (row.result_json) {
    const result = typeof row.result_json === 'string' ? JSON.parse(row.result_json) as { id: number } : row.result_json;
    return read(result.id);
  }
  const config = await create();
  await tx.execute('UPDATE weacon_agent_config_requests SET result_json = ? WHERE actor_sso_id = ? AND request_id = ?',
    [JSON.stringify({ id: config.id }), actor.ssoId, requestId]);
  return config;
}
