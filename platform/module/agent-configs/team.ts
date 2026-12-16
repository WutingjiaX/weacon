import type { SessionIdentity } from '../auth';
import type { WeaconTransaction } from '../rds';
import type { AgentConfigInput } from './types';
import { requireTeamAgentAccess } from './access';
import { createConfig, updateConfig, deleteConfig, importConfig, listConfigs, readConfig, resolveTeamConfig } from './store';
const owner = (teamId: number) => ({ type: 'team', teamId }) as const;
export const listTeamAgentConfigs = (actor: SessionIdentity, teamId: number) => listConfigs(actor, owner(teamId));
export const getTeamAgentConfig = (actor: SessionIdentity, teamId: number, id: number) => readConfig(actor, owner(teamId), id);
export const resolveTeamAgentConfig = resolveTeamConfig;
export async function lockTeamAgentConfig(tx: WeaconTransaction, actor: SessionIdentity, teamId: number, id: number): Promise<void> {
  await requireTeamAgentAccess(actor, teamId, true, tx);
  await readConfig(actor, owner(teamId), id, tx);
}
export const createTeamAgentConfig = (actor: SessionIdentity, teamId: number, input: AgentConfigInput, chat?: string) => createConfig(actor, owner(teamId), input, chat);
export const importPersonalAgentToTeam = (actor: SessionIdentity, teamId: number, input: AgentConfigInput, chat?: string) => importConfig(actor, owner(teamId), input, chat);
export const updateTeamAgentConfig = (actor: SessionIdentity, teamId: number, id: number, input: AgentConfigInput, chat?: string) => updateConfig(actor, owner(teamId), id, input, chat);
export const deleteTeamAgentConfig = (actor: SessionIdentity, teamId: number, id: number, input: AgentConfigInput, chat?: string) => deleteConfig(actor, owner(teamId), id, input, chat);
