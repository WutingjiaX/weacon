import 'server-only';
import { randomBytes } from 'node:crypto';
import { DEFAULT_AGENT_PROVIDER, isChatProvider, type ChatProvider } from '../tasks/providers';
import type { SessionIdentity } from '../auth';
import { type WeaconTransaction, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { UserAgentConfigError, validateAgentFiles, validateAgentName, personalConfigVersion, parseStoredAgentFiles, serializeAgentFiles, agentAssetFiles, hasExtendedAssets } from './files';
import { requireTeamAgentAccess } from './access';
import { configCreateRequest, recordConfigChange } from './mutations';
import { ensureUnifiedAgentStorage } from './storage';
import type { AgentConfig, AgentConfigInput, AgentConfigScope, AgentConfigSummary } from './types';
import { canManageTeamAgent, sameBoundWorkspace } from './types';
import { assertConfigVersion, positiveConfigId } from './version';
import { parseDispatchSettings, readDispatchSettings, writeDispatchSettings } from './dispatch-settings';

export interface ConfigOwner { type: AgentConfigScope; teamId?: number }
interface ConfigSummaryRow {
  legacy_id: number; type: AgentConfigScope; owner_sso_id: string | null; team_id: number | null;
  default_provider?: string;
  description?: string;
  name: string; revision: number; updated_by: string; updated_at: Date | string;
  source_name?: string | null; source_username?: string | null; source_email?: string | null;
}
export interface ConfigRow extends ConfigSummaryRow {
  id: number; agents_md: string; skills: string | AgentConfig['skills'];
  share_token: string | null; created_by: string;
  repository_template_id?: number | null;
  bound_workspace?: AgentConfig['boundWorkspace'] | string;
  source_snapshot: string | AgentConfig['sourceSnapshot']; created_at: Date | string;
}
const CONFIG_FROM = `FROM weacon_agent_configs config
  JOIN weacon_agent_config_legacy_ids legacy ON legacy.agent_config_id = config.id AND legacy.legacy_type = config.type`;
const FULL_COLUMNS = 'config.*, legacy.legacy_id';
const SUMMARY_COLUMNS = `config.type, config.owner_sso_id, config.team_id, config.name, config.revision,
  config.updated_by, config.updated_at, legacy.legacy_id`;
const SELECT = `SELECT ${FULL_COLUMNS} ${CONFIG_FROM}`;
const missing = () => new UserAgentConfigError('Agent 不存在或当前用户不可访问', 404, 'AGENT_NOT_FOUND');
function decodeBoundWorkspace(row: Pick<ConfigRow, 'bound_workspace'>) {
  return typeof row.bound_workspace === 'string' ? JSON.parse(row.bound_workspace) as AgentConfig['boundWorkspace'] : row.bound_workspace;
}
function duplicate(error: unknown): never {
  const value = error as { code?: string; original?: { code?: string } };
  if (value?.code === 'ER_DUP_ENTRY' || value?.original?.code === 'ER_DUP_ENTRY') {
    throw new UserAgentConfigError('已存在同名 Agent 或已经导入该配置', 409, 'DUPLICATE_AGENT_NAME');
  }
  throw error;
}
function presentConfigSummary(row: ConfigSummaryRow, readonly: boolean, sourceName: string | null): AgentConfigSummary {
  return {
    id: Number(row.legacy_id), scope: row.type,
    ...(row.team_id == null ? {} : { teamId: Number(row.team_id) }),
    defaultProvider: isChatProvider(row.default_provider) ? row.default_provider : DEFAULT_AGENT_PROVIDER,
    name: row.name, description: row.description, revision: Number(row.revision), updatedBy: row.updated_by,
    updatedAt: new Date(row.updated_at).toISOString(), sourceName, readonly,
  };
}
export function presentConfig(row: ConfigRow, readonly = false, sourceName: string | null = null): AgentConfig {
  const config = {
    ...presentConfigSummary(row, readonly, sourceName),
    globalId: Number(row.id), type: row.type, agentsMd: row.agents_md,
    ...parseStoredAgentFiles(row.skills),
    unifiedVersion: `agent:${row.revision}`, createdBy: row.created_by,
    sourceSnapshot: typeof row.source_snapshot === 'string' ? JSON.parse(row.source_snapshot) as AgentConfig['sourceSnapshot'] : row.source_snapshot,
    createdAt: new Date(row.created_at).toISOString(),
    capabilities: { canEdit: !readonly, canDelete: !readonly, canShare: !readonly && row.type === 'personal', canBind: row.type === 'personal' || !readonly },
  };
  return { ...config, version: row.type === 'team' ? `team:${row.revision}` : personalConfigVersion(config) };
}
export async function legacyConfigRow(type: AgentConfigScope, id: number, tx?: WeaconTransaction): Promise<ConfigRow | null> {
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  return query<ConfigRow>(`${SELECT} WHERE legacy.legacy_type = ? AND legacy.legacy_id = ?${tx ? ' FOR UPDATE' : ''}`, [type, id]);
}
export async function globalConfigRow(id: number): Promise<ConfigRow | null> {
  await ensureUnifiedAgentStorage();
  return queryOneWeaconRow<ConfigRow>(`${SELECT} WHERE config.id = ?`, [id]);
}
/** Alias tombstones outlive source deletion so successful imports can replay their receipt. */
export async function legacyIdForGlobalConfig(type: AgentConfigScope, id: number): Promise<number | null> {
  await ensureUnifiedAgentStorage();
  const alias = await queryOneWeaconRow<{ legacy_id: number }>(
    'SELECT legacy_id FROM weacon_agent_config_legacy_ids WHERE legacy_type = ? AND agent_config_id = ?', [type, id],
  );
  return alias ? Number(alias.legacy_id) : null;
}
type ConfigIdentityRow = Pick<ConfigRow, 'id' | 'type' | 'team_id' | 'owner_sso_id'>;

async function requireConfigReadAccess<Row extends ConfigIdentityRow>(
  actor: SessionIdentity, owner: ConfigOwner, row: Row | null, tx?: WeaconTransaction,
): Promise<Row> {
  if (!row || row.type !== owner.type || (owner.type === 'team' && Number(row.team_id) !== owner.teamId)) throw missing();
  if (owner.type === 'team' || row.owner_sso_id === actor.ssoId) return row;
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const imported = await query<{ id: number }>(
    `SELECT id FROM weacon_agent_config_imports WHERE agent_config_id = ? AND importer_sso_id = ?${tx ? ' FOR UPDATE' : ''}`, [row.id, actor.ssoId],
  );
  if (!imported) throw missing();
  return row;
}
export async function readConfig(actor: SessionIdentity, owner: ConfigOwner, id: number, tx?: WeaconTransaction): Promise<AgentConfig> {
  await ensureUnifiedAgentStorage(tx);
  // Team before Agent before Bot is the shared lock order for all writers.
  const role = owner.type === 'team' ? await requireTeamAgentAccess(actor, owner.teamId!, false, tx) : null;
  const row = await requireConfigReadAccess(actor, owner, await legacyConfigRow(owner.type, id, tx), tx);
  if (owner.type === 'team' || row.owner_sso_id === actor.ssoId) {
    const settings = row.repository_template_id === undefined || role === 'observer' ? {}
      : await readDispatchSettings(Number(row.id), row.repository_template_id, owner, tx);
    const boundWorkspace = role !== 'observer' ? decodeBoundWorkspace(row) : undefined;
    return { ...presentConfig(row, owner.type === 'team' && !canManageTeamAgent(role)), ...settings,
      ...(boundWorkspace !== undefined ? { boundWorkspace } : {}) };
  }
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const user = await query<{ name: string | null; username: string | null; email: string | null }>('SELECT name, username, email FROM weacon_users WHERE sso_id = ?', [row.owner_sso_id]);
  return presentConfig(row, true, user?.name || user?.username || user?.email || row.owner_sso_id);
}

/** Resolve a scoped Agent identity and revision without loading its file assets. */
export async function readConfigReference(actor: SessionIdentity, owner: ConfigOwner, id: number, tx?: WeaconTransaction,
  includeDispatchSettings = false): Promise<Pick<AgentConfig,
    'id' | 'globalId' | 'scope' | 'name' | 'revision' | 'defaultProvider' | 'teamId' | 'repositoryTemplate' | 'devboxIds' | 'boundWorkspace' | 'agentOnlyDevboxes'>
    & { revision: number; readonly?: boolean }> {
  await ensureUnifiedAgentStorage(tx);
  if (owner.type === 'team') await requireTeamAgentAccess(actor, owner.teamId!, false, tx);
  const query = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  const providerColumn = await (await import('../rds/schema')).agentChatSchemaAvailable(tx) ? ', config.default_provider' : '';
  let settingsColumn = includeDispatchSettings && await (await import('../rds/schema')).agentTaskDispatchSchemaAvailable(tx)
    ? ', config.repository_template_id' : '';
  if (settingsColumn && await (await import('../rds/schema')).agentBoundWorkspaceSchemaAvailable(tx)) settingsColumn += ', config.bound_workspace';
  const row = await query<ConfigIdentityRow & Pick<ConfigSummaryRow, 'name' | 'revision' | 'default_provider'> & Pick<ConfigRow, 'repository_template_id' | 'bound_workspace'>>(
    `SELECT config.id, config.type, config.team_id, config.owner_sso_id, config.name, config.revision${providerColumn}${settingsColumn} ${CONFIG_FROM}
      WHERE legacy.legacy_type = ? AND legacy.legacy_id = ?${tx ? ' FOR UPDATE' : ''}`, [owner.type, id],
  );
  const config = await requireConfigReadAccess(actor, owner, row, tx);
  const imported = config.type === 'personal' && config.owner_sso_id !== actor.ssoId;
  const settings = settingsColumn && !imported ? await readDispatchSettings(Number(config.id), config.repository_template_id ?? null, owner, tx) : {};
  const boundWorkspace = settingsColumn && !imported ? decodeBoundWorkspace(config) : undefined;
  return { id, globalId: Number(config.id), scope: config.type, name: config.name, revision: Number(config.revision),
    defaultProvider: isChatProvider(config.default_provider) ? config.default_provider : DEFAULT_AGENT_PROVIDER,
    ...(includeDispatchSettings ? { ...settings, readonly: imported } : {}),
    ...(boundWorkspace !== undefined ? { boundWorkspace } : {}),
    ...(config.team_id == null ? {} : { teamId: Number(config.team_id) }) };
}
async function listVisibleConfigs<Row extends ConfigSummaryRow, Result>(
  actor: SessionIdentity,
  owner: ConfigOwner,
  view: 'full' | 'summary',
  present: (row: Row, readonly: boolean, sourceName: string | null) => Result,
): Promise<Result[]> {
  await ensureUnifiedAgentStorage();
  const teamReadonly = owner.type === 'team' && !canManageTeamAgent(await requireTeamAgentAccess(actor, owner.teamId!));
  let columns = FULL_COLUMNS;
  if (view === 'summary') {
    columns = SUMMARY_COLUMNS;
    const schema = await import('../rds/schema');
    if (await schema.agentChatSchemaAvailable()) columns += ', config.default_provider';
    if (await schema.orchestratorAgentSchemaAvailable()) columns += ', config.description';
  }
  const order = 'ORDER BY config.updated_at DESC, config.id DESC';
  if (owner.type === 'team') {
    const rows = await queryWeaconRows<Row>(`SELECT ${columns} ${CONFIG_FROM}
      WHERE config.type = 'team' AND config.team_id = ? ${order}`, [owner.teamId]);
    return rows.map((row) => present(row, teamReadonly, null));
  }
  const rows = await queryWeaconRows<Row>(`SELECT ${columns}, owner.name AS source_name, owner.username AS source_username, owner.email AS source_email
    ${CONFIG_FROM}
    LEFT JOIN weacon_users owner ON owner.sso_id = config.owner_sso_id
    WHERE config.type = 'personal' AND (config.owner_sso_id = ? OR EXISTS
      (SELECT 1 FROM weacon_agent_config_imports imported WHERE imported.agent_config_id = config.id AND imported.importer_sso_id = ?))
    ${order}`, [actor.ssoId, actor.ssoId]);
  return rows.map((row) => {
    const readonly = row.owner_sso_id !== actor.ssoId;
    return present(row, readonly, readonly ? row.source_name || row.source_username || row.source_email || row.owner_sso_id : null);
  });
}
export const listConfigs = (actor: SessionIdentity, owner: ConfigOwner) => listVisibleConfigs(actor, owner, 'full', presentConfig);
export const listConfigSummaries = (actor: SessionIdentity, owner: ConfigOwner) => listVisibleConfigs(actor, owner, 'summary', presentConfigSummary);

export async function resolvePersonalConfig(ssoId: string, id: number): Promise<AgentConfig | null> {
  try { return await readConfig({ ssoId, email: '', username: '' }, { type: 'personal' }, id); }
  catch (error) { if (error instanceof UserAgentConfigError && error.code === 'AGENT_NOT_FOUND') return null; throw error; }
}
export async function resolveTeamConfig(teamId: number, id: number): Promise<AgentConfig | null> {
  await ensureUnifiedAgentStorage();
  const row = await legacyConfigRow('team', id);
  if (!row || Number(row.team_id) !== teamId) return null;
  const team = await queryOneWeaconRow<{ archived_at: Date | string | null }>('SELECT archived_at FROM weacon_teams WHERE id = ?', [teamId]);
  return team && !team.archived_at ? presentConfig(row) : null;
}
async function requireWrite(actor: SessionIdentity, owner: ConfigOwner, tx: WeaconTransaction): Promise<void> {
  if (owner.type === 'team') await requireTeamAgentAccess(actor, positiveConfigId(owner.teamId, 'teamId'), true, tx);
}
function editable(config: AgentConfig): void {
  if (config.readonly) throw new UserAgentConfigError('Agent 配置只读，请创建独立快照或联系管理员', 403, config.scope === 'team' ? 'TEAM_AGENT_READ_ONLY' : 'READ_ONLY');
}
async function requestedProvider(value: unknown, fallback: ChatProvider): Promise<ChatProvider> {
  if (value === undefined) return fallback;
  if (!isChatProvider(value)) throw new UserAgentConfigError('请选择有效的默认 AI Agent');
  if (!await (await import('../rds/schema')).agentChatSchemaAvailable()) {
    throw new UserAgentConfigError('默认 AI Agent 需要数据库迁移 075', 503);
  }
  return value;
}

async function requestedDescription(value: unknown): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.includes('\0') || value.length > 1000) {
    throw new UserAgentConfigError('Agent 描述最多 1000 个字符');
  }
  if (!await (await import('../rds/schema')).orchestratorAgentSchemaAvailable()) {
    throw new UserAgentConfigError('Agent 描述需要数据库迁移 089', 503);
  }
  return value.trim();
}

async function insertConfig(tx: WeaconTransaction, actor: SessionIdentity, owner: ConfigOwner, name: string,
  files: { agentsMd: string; skills: AgentConfig['skills']; files?: AgentConfig['files'] }, sourceSnapshot: AgentConfig['sourceSnapshot'] = null, defaultProvider: ChatProvider = DEFAULT_AGENT_PROVIDER, description?: string): Promise<AgentConfig> {
  const result = await tx.execute(
    `INSERT INTO weacon_agent_configs (type, owner_sso_id, team_id, name, agents_md, skills, created_by, updated_by, source_snapshot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [owner.type, owner.type === 'personal' ? actor.ssoId : null, owner.type === 'team' ? owner.teamId : null,
      name, files.agentsMd, serializeAgentFiles(files), actor.ssoId, actor.ssoId, sourceSnapshot ? JSON.stringify(sourceSnapshot) : null],
  );
  const id = Number(result.insertId);
  if (defaultProvider !== DEFAULT_AGENT_PROVIDER) {
    await tx.execute('UPDATE weacon_agent_configs SET default_provider = ? WHERE id = ?', [defaultProvider, id]);
  }
  if (description) {
    await tx.execute('UPDATE weacon_agent_configs SET description = ?, updated_at = updated_at WHERE id = ?', [description, id]);
  }
  // Migration advances the global allocator beyond BOTH legacy namespaces, including deleted IDs.
  await tx.execute('INSERT INTO weacon_agent_config_legacy_ids (legacy_type, legacy_id, agent_config_id) VALUES (?, ?, ?)', [owner.type, id, id]);
  return readConfig(actor, owner, id, tx);
}
export async function createConfig(actor: SessionIdentity, owner: ConfigOwner, input: AgentConfigInput, sourceChatId?: string): Promise<AgentConfig> {
  await ensureUnifiedAgentStorage();
  const name = validateAgentName(input.name);
  const defaultProvider = await requestedProvider(input.defaultProvider, DEFAULT_AGENT_PROVIDER);
  const description = await requestedDescription(input.description);
  const settings = parseDispatchSettings(input);
  const files = input.agentsMd === undefined && input.skills === undefined && input.files === undefined ? validateAgentFiles('', []) : validateAgentFiles(input.agentsMd, input.skills, input.files);
  const hashInput: unknown[] = owner.type === 'team' ? ['team', owner.teamId, 'create', name, files] : ['personal', 'create', name, files];
  if (defaultProvider !== DEFAULT_AGENT_PROVIDER) hashInput.push(defaultProvider);
  const hasDispatchSettings = settings.repositoryTemplate !== undefined || settings.devboxIds !== undefined || settings.boundWorkspace !== undefined;
  if (hasDispatchSettings) hashInput.push(settings);
  if (description) hashInput.push({ description });
  return withWeaconTransaction(async (tx) => {
    await requireWrite(actor, owner, tx);
    return configCreateRequest(tx, actor, input.requestId, hashInput, async () => {
      const created = await insertConfig(tx, actor, owner, name, files, null, defaultProvider, description);
      await writeDispatchSettings(tx, actor, owner, created.globalId, settings);
      const config = hasDispatchSettings ? await readConfig(actor, owner, created.id, tx) : created;
      await recordConfigChange(tx, actor, 'create', config, undefined, sourceChatId);
      return config;
    }, (id) => readConfig(actor, owner, id, tx));
  }).catch(duplicate);
}
export async function updateConfig(actor: SessionIdentity, owner: ConfigOwner, id: number, input: AgentConfigInput, sourceChatId?: string): Promise<AgentConfig> {
  await ensureUnifiedAgentStorage();
  const preferred = await requestedProvider(input.defaultProvider, DEFAULT_AGENT_PROVIDER);
  const description = await requestedDescription(input.description);
  const settings = parseDispatchSettings(input);
  return withWeaconTransaction(async (tx) => {
    await requireWrite(actor, owner, tx);
    const before = await readConfig(actor, owner, id, tx);
    editable(before); assertConfigVersion(before, input);
    const name = input.name === undefined ? before.name : validateAgentName(input.name);
    if (input.files === undefined && input.skills !== undefined && hasExtendedAssets(agentAssetFiles(before))) {
      throw new UserAgentConfigError('此 Agent 包含完整文件资产，请升级客户端后使用 files 提交，避免丢失文件', 409, 'CLIENT_UPGRADE_REQUIRED');
    }
    const files = validateAgentFiles(input.agentsMd === undefined ? before.agentsMd : input.agentsMd,
      input.skills === undefined ? before.skills : input.skills,
      input.files === undefined && input.skills === undefined ? before.files : input.files);
    const providerChanged = input.defaultProvider !== undefined && preferred !== before.defaultProvider;
    const templateChanged = settings.repositoryTemplate !== undefined
      && (settings.repositoryTemplate?.id !== before.repositoryTemplate?.id || settings.repositoryTemplate?.teamId !== before.repositoryTemplate?.teamId);
    const devboxesChanged = settings.devboxIds !== undefined && JSON.stringify(settings.devboxIds) !== JSON.stringify(before.devboxIds ?? []);
    const boundWorkspaceChanged = settings.boundWorkspace !== undefined && !sameBoundWorkspace(settings.boundWorkspace, before.boundWorkspace);
    const descriptionChanged = description !== undefined && description !== before.description;
    if (!descriptionChanged && !providerChanged && !templateChanged && !devboxesChanged && !boundWorkspaceChanged && name === before.name
      && files.agentsMd === before.agentsMd && serializeAgentFiles(files) === serializeAgentFiles(before)) return before;
    await tx.execute(`UPDATE weacon_agent_configs SET name = ?, agents_md = ?, skills = ?, updated_by = ?, revision = revision + 1,
      updated_at = GREATEST(CURRENT_TIMESTAMP(3), updated_at + INTERVAL 1000 MICROSECOND) WHERE id = ?`,
    [name, files.agentsMd, serializeAgentFiles(files), actor.ssoId, before.globalId]);
    if (providerChanged) await tx.execute('UPDATE weacon_agent_configs SET default_provider = ?, updated_at = updated_at WHERE id = ?', [preferred, before.globalId]);
    if (descriptionChanged) await tx.execute('UPDATE weacon_agent_configs SET description = ?, updated_at = updated_at WHERE id = ?', [description, before.globalId]);
    await writeDispatchSettings(tx, actor, owner, before.globalId, {
      repositoryTemplate: templateChanged ? settings.repositoryTemplate : undefined,
      devboxIds: devboxesChanged ? settings.devboxIds : undefined,
      boundWorkspace: boundWorkspaceChanged ? settings.boundWorkspace : undefined,
    });
    const config = await readConfig(actor, owner, id, tx);
    await recordConfigChange(tx, actor, 'update', config, before, sourceChatId);
    return config;
  }).catch(duplicate);
}
export async function deleteConfig(actor: SessionIdentity, owner: ConfigOwner, id: number, input: AgentConfigInput, sourceChatId?: string): Promise<void> {
  await ensureUnifiedAgentStorage();
  await withWeaconTransaction(async (tx) => {
    await requireWrite(actor, owner, tx);
    const before = await readConfig(actor, owner, id, tx);
    assertConfigVersion(before, input);
    if (owner.type === 'team') editable(before);
    if (input.operation === 'unlink' && !before.readonly) throw new UserAgentConfigError('仅导入的软链接可以 unlink');
    const botScope = owner.type === 'team' ? " AND scope <> 'user'" : before.readonly ? ' AND owner_sso_id = ?' : '';
    const bot = await tx.queryOne<{ id: number }>(
      `SELECT id FROM weacon_user_bots WHERE agent_config_id = ?${botScope} LIMIT 1 FOR UPDATE`,
      before.readonly ? [before.globalId, actor.ssoId] : [before.globalId],
    );
    if (bot) throw new UserAgentConfigError('Agent 正被 Bot 使用，请先解除绑定', 409, 'AGENT_IN_USE');
    // Personal Bot references must not prevent a team member from removing a Team Agent.
    if (owner.type === 'team') {
      await tx.execute(
        `UPDATE weacon_user_bots SET agent_config_id = NULL, worktree_team_agent_config_id = NULL, config_version = config_version + 1
          WHERE agent_config_id = ? AND scope = 'user'`,
        [before.globalId],
      );
    }
    await tx.execute(`DELETE FROM weacon_agent_config_imports WHERE agent_config_id = ?${before.readonly ? ' AND importer_sso_id = ?' : ''}`,
      before.readonly ? [before.globalId, actor.ssoId] : [before.globalId]);
    if (!before.readonly) await tx.execute('DELETE FROM weacon_agent_configs WHERE id = ?', [before.globalId]);
    await recordConfigChange(tx, actor, before.readonly ? 'unlink' : 'delete', before, before, sourceChatId);
  });
}
export async function shareConfig(actor: SessionIdentity, owner: ConfigOwner, id: number, input: AgentConfigInput, sourceChatId?: string): Promise<string | null> {
  await ensureUnifiedAgentStorage();
  // Shared implementation, existing product policy: team content cannot leave the team via a share token.
  if (owner.type === 'team') throw new UserAgentConfigError('团队 Agent 暂不开放外部分享', 403, 'TEAM_SHARE_DISABLED');
  return withWeaconTransaction(async (tx) => {
    const before = await readConfig(actor, owner, id, tx);
    editable(before); assertConfigVersion(before, input);
    const row = await legacyConfigRow(owner.type, id, tx);
    const token = input.operation === 'revoke-share' ? null : row!.share_token ?? randomBytes(32).toString('base64url');
    await tx.execute('UPDATE weacon_agent_configs SET share_token = ?, updated_at = updated_at WHERE id = ?', [token, before.globalId]);
    await recordConfigChange(tx, actor, input.operation, before, before, sourceChatId);
    return token;
  });
}
export async function importConfig(actor: SessionIdentity, owner: ConfigOwner, input: AgentConfigInput, sourceChatId?: string): Promise<AgentConfig> {
  await ensureUnifiedAgentStorage();
  const snapshotFromPersonal = input.operation === 'import-from-personal';
  if (snapshotFromPersonal && owner.type !== 'team') throw new UserAgentConfigError('快照导入的目标必须是团队');
  if (!snapshotFromPersonal && owner.type === 'team') throw new UserAgentConfigError('团队 Agent 暂不开放分享引用', 403, 'TEAM_SHARE_DISABLED');
  if (!snapshotFromPersonal && (typeof input.shareToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.shareToken))) throw new UserAgentConfigError('分享链接无效');
  if (!snapshotFromPersonal && input.mode !== 'symlink' && input.mode !== 'snapshot') throw new UserAgentConfigError('导入方式无效');
  const sourceId = snapshotFromPersonal ? positiveConfigId(input.sourceId, 'sourceId') : undefined;
  const explicitName = snapshotFromPersonal || input.name !== undefined ? validateAgentName(input.name) : undefined;
  if (snapshotFromPersonal && typeof input.sourceVersion !== 'string') throw new UserAgentConfigError('缺少来源版本，请重新读取个人 Agent');
  const hashInput = snapshotFromPersonal ? ['team', owner.teamId, 'import-from-personal', sourceId, input.sourceVersion, explicitName]
    : ['personal', 'import', input.shareToken, input.mode, input.name ?? null];
  return withWeaconTransaction(async (tx) => {
    await requireWrite(actor, owner, tx);
    return configCreateRequest(tx, actor, input.requestId, hashInput, async () => {
      let row: ConfigRow | null;
      let source: AgentConfig;
      if (snapshotFromPersonal) {
        source = await readConfig(actor, { type: 'personal' }, sourceId!, tx);
        assertConfigVersion(source, { expectedVersion: input.sourceVersion });
        row = await legacyConfigRow('personal', sourceId!, tx);
      } else {
        row = await tx.queryOne<ConfigRow>(`${SELECT} WHERE config.type = 'personal' AND config.share_token = ? FOR UPDATE`, [input.shareToken]);
        if (!row) throw new UserAgentConfigError('分享链接不存在或已失效', 404, 'SHARE_NOT_FOUND');
        if (row.owner_sso_id === actor.ssoId) throw new UserAgentConfigError('不能导入自己的 Agent');
        source = presentConfig(row);
      }
      let config: AgentConfig;
      if (!snapshotFromPersonal && input.mode === 'symlink') {
        await tx.execute('INSERT INTO weacon_agent_config_imports (importer_sso_id, agent_config_id) VALUES (?, ?)', [actor.ssoId, row!.id]);
        config = await readConfig(actor, { type: 'personal' }, Number(row!.legacy_id), tx);
      } else {
        let name = explicitName ?? source.name;
        if (!explicitName) {
          const names = await tx.query<{ name: string }>('SELECT name FROM weacon_agent_configs WHERE type = ? AND owner_sso_id = ? FOR UPDATE', ['personal', actor.ssoId]);
          const used = new Set(names.map((item) => item.name));
          for (let i = 1; used.has(name); i++) {
            const suffix = ` 副本${i === 1 ? '' : ` ${i}`}`;
            name = `${Array.from(source.name).slice(0, 64 - suffix.length).join('')}${suffix}`;
          }
        }
        config = await insertConfig(tx, actor, owner, name, validateAgentFiles(source.agentsMd, source.skills, source.files),
          { id: source.id, name: source.name, version: source.version }, source.defaultProvider, source.description);
      }
      await recordConfigChange(tx, actor, input.operation, config, undefined, sourceChatId);
      return config;
    }, (id) => readConfig(actor, owner, id, tx));
  }).catch(duplicate);
}

/** One copy operation for every source/target ownership combination. No ownership mutation. */
export async function copyConfig(actor: SessionIdentity, owner: ConfigOwner, input: AgentConfigInput, sourceChatId?: string): Promise<AgentConfig> {
  await ensureUnifiedAgentStorage();
  const sourceId = positiveConfigId(input.sourceId, 'sourceId');
  const sourceRow = await globalConfigRow(sourceId);
  if (typeof input.sourceVersion !== 'string' || !/^agent:[1-9]\d*$/.test(input.sourceVersion)) throw new UserAgentConfigError('缺少来源统一版本');
  const name = validateAgentName(input.name);
  return withWeaconTransaction(async (tx) => {
    const teams = [...new Set([owner.type === 'team' ? owner.teamId : undefined, sourceRow?.type === 'team' ? Number(sourceRow.team_id) : undefined].filter((id): id is number => id !== undefined))].sort((a, b) => a - b);
    // Lock in a stable order; source authorization belongs inside creation, not receipt replay.
    for (const teamId of teams) await tx.queryOne('SELECT id FROM weacon_teams WHERE id = ? FOR UPDATE', [teamId]);
    await requireWrite(actor, owner, tx);
    return configCreateRequest(tx, actor, input.requestId, ['copy', owner.type, owner.teamId ?? null, sourceId, input.sourceVersion, name], async () => {
      if (!sourceRow) throw missing();
      const source = await readConfig(actor, { type: sourceRow.type, teamId: sourceRow.team_id == null ? undefined : Number(sourceRow.team_id) }, Number(sourceRow.legacy_id), tx);
      assertConfigVersion(source, { expectedVersion: input.sourceVersion });
      const config = await insertConfig(tx, actor, owner, name, validateAgentFiles(source.agentsMd, source.skills, source.files),
        { id: source.globalId!, name: source.name, version: source.unifiedVersion!, type: source.scope, protocolVersion: 2 }, source.defaultProvider, source.description);
      await recordConfigChange(tx, actor, 'copy', config, undefined, sourceChatId);
      return config;
    }, (id) => readConfig(actor, owner, id, tx));
  }).catch(duplicate);
}
