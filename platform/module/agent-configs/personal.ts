import type { SessionIdentity } from '../auth';
import type { AgentConfigInput } from './types';
import { createConfig, updateConfig, deleteConfig, shareConfig, importConfig } from './store';
const owner = { type: 'personal' } as const;
// Legacy names are adapters only; all content mutations use the unified store.
export const createPersonalConfig = (actor: SessionIdentity, input: AgentConfigInput, chat?: string) => createConfig(actor, owner, input, chat);
export const updatePersonalConfig = (actor: SessionIdentity, id: number, input: AgentConfigInput, chat?: string) => updateConfig(actor, owner, id, input, chat);
export const deletePersonalConfig = (actor: SessionIdentity, id: number, input: AgentConfigInput, chat?: string) => deleteConfig(actor, owner, id, input, chat);
export const sharePersonalConfig = (actor: SessionIdentity, id: number, input: AgentConfigInput, chat?: string) => shareConfig(actor, owner, id, input, chat);
export const importPersonalConfig = (actor: SessionIdentity, input: AgentConfigInput, chat?: string) => importConfig(actor, owner, input, chat);
