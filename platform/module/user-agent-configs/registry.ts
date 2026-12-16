import 'server-only';
// Compatibility surface: old callers keep their personal IDs and versions.
export * from '../agent-configs/files';
import { randomUUID } from 'node:crypto';
import type { WeaconTransaction } from '../rds';
import * as agents from '../agent-configs/store';
import type { AgentConfigInput } from '../agent-configs/types';
const actor = (ssoId: string) => ({ ssoId, email: '', username: '' });
export const listUserAgentConfigs = (ssoId: string) => agents.listConfigs(actor(ssoId), { type: 'personal' });
export const resolveVisibleUserAgentConfig = (ssoId: string, id: number) => agents.resolvePersonalConfig(ssoId, id);
export const lockVisibleUserAgentConfig = (tx: WeaconTransaction, ssoId: string, id: number) => agents.readConfig(actor(ssoId), { type: 'personal' }, id, tx).then(() => {});
export const createUserAgentConfig = (ssoId: string, name: unknown, files?: { agentsMd: unknown; skills?: unknown; files?: unknown }) =>
  agents.createConfig(actor(ssoId), { type: 'personal' }, { operation: 'create', requestId: randomUUID(), name, ...files });
export const updateUserAgentConfig = (ssoId: string, id: number, input: { name?: unknown; agentsMd?: unknown; skills?: unknown; files?: unknown; expectedUpdatedAt: unknown }) =>
  agents.updateConfig(actor(ssoId), { type: 'personal' }, id, { operation: 'update', ...input });
export async function deleteUserAgentConfig(ssoId: string, id: number): Promise<void> {
  // The oldest DELETE API has no version field. Capture its baseline before the locked delete.
  const config = await agents.readConfig(actor(ssoId), { type: 'personal' }, id);
  return agents.deleteConfig(actor(ssoId), { type: 'personal' }, id, { operation: 'delete', expectedVersion: config.version });
}
export async function shareUserAgentConfig(ssoId: string, id: number): Promise<string> {
  const config = await agents.readConfig(actor(ssoId), { type: 'personal' }, id);
  return (await agents.shareConfig(actor(ssoId), { type: 'personal' }, id, { operation: 'share', expectedVersion: config.version }))!;
}
export const importUserAgentConfig = (ssoId: string, shareToken: unknown, mode: unknown) =>
  agents.importConfig(actor(ssoId), { type: 'personal' }, { operation: 'import', requestId: randomUUID(), shareToken: typeof shareToken === 'string' ? shareToken.trim() : shareToken, mode } as AgentConfigInput);
