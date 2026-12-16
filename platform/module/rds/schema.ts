import 'server-only';

import { queryOneWeaconRow, type WeaconTransaction } from './index';

const AGENT_WS_VERSION = '048';
const AGENT_WS_CHECKSUM = '2b11c86f6a2af707b262a734fa8e7c1435543574d4544af53c0284d175db01d4';
const PREVIOUS_VERSION = '057';
const PREVIOUS_CHECKSUM = '6345d0d84a32df49982a505e99a3893dae27582c919bf20bd01a69d8ea962598';
const EXPECTED_VERSION = '089';
const EXPECTED_CHECKSUM = 'ba64a46fee5653436a16d22c54f7deb74c0feadb1d5e042c84d73c1c08dffcc9';
const RESTART_QUERY_VERSION = '062';
const RESTART_QUERY_CHECKSUM = '8104e4e5c61ddb4e279a3e994d2f6bfe04938c32ab68210643a4da15992d6a60';
const ACTION_QUERY_VERSION = '075';
const ACTION_QUERY_CHECKSUM = '8c9619fd7b699af9ee41d3739c3d08aef2219d6733572c1b98a6dc15e2f02018';
const AGENT_CHAT_VERSION = '075';
const AGENT_CHAT_CHECKSUM = '8c9619fd7b699af9ee41d3739c3d08aef2219d6733572c1b98a6dc15e2f02018';
const LOCAL_AGENT_ACTIVATION_VERSION = '076';
const LOCAL_AGENT_ACTIVATION_CHECKSUM = '3e23f7d1e706f2c5d9f05c715e79e4d68317e14df3db12d9997c3635d18526d6';
const CHAT_CREATION_LINKS_VERSION = '077';
const CHAT_CREATION_LINKS_CHECKSUM = '624de9b781af0662b7588c2b5c6f94dde514735783f50b1e7a5fa1be5a5d190a';
const GROUP_COMPLETION_VERSION = '077';
const GROUP_COMPLETION_CHECKSUM = '624de9b781af0662b7588c2b5c6f94dde514735783f50b1e7a5fa1be5a5d190a';
const LARK_USER_EMAIL_CACHE_VERSION = '078';
const LARK_USER_EMAIL_CACHE_CHECKSUM = 'fa40f08c6ba9a40c5cd87fecf593885caee1ffd393cbcf66c147699367061814';
const TEAM_DIGITAL_EMPLOYEE_CONFIG_VERSION = '079';
const TEAM_DIGITAL_EMPLOYEE_CONFIG_CHECKSUM = '810e72aa2fb5d3c8124f97a68a8264e8c3b46504dc6aef9ef58726ee46fd62fa';
const TEAM_ORCHESTRATOR_VERSION = '079';
const TEAM_ORCHESTRATOR_CHECKSUM = '810e72aa2fb5d3c8124f97a68a8264e8c3b46504dc6aef9ef58726ee46fd62fa';
const SCHEDULED_TASK_INTERVAL_VERSION = '080';
const SCHEDULED_TASK_INTERVAL_CHECKSUM = 'c65377ec6b0f9f6b1df06d159f1be5942093c5d798bbc885a2bdd6b9ce04f542';
const ORCHESTRATOR_APPROVAL_VERSION = '080';
const ORCHESTRATOR_APPROVAL_CHECKSUM = 'c65377ec6b0f9f6b1df06d159f1be5942093c5d798bbc885a2bdd6b9ce04f542';

const AGENT_TASK_DISPATCH_VERSION = '081';
const AGENT_TASK_DISPATCH_CHECKSUM = '15b749bbda5be7e56b784497d4f94dac1492577522dff061ea8ea0c97135763d';
const AGENT_BOUND_WORKSPACE_VERSION = '081';
const AGENT_BOUND_WORKSPACE_CHECKSUM = '15b749bbda5be7e56b784497d4f94dac1492577522dff061ea8ea0c97135763d';
const WEB_AGENT_WORKSPACE_VERSION = '081';
const WEB_AGENT_WORKSPACE_CHECKSUM = '15b749bbda5be7e56b784497d4f94dac1492577522dff061ea8ea0c97135763d';
const DESKTOP_SCHEMA_VERSION = '082';
const DESKTOP_SCHEMA_CHECKSUM = '2a945d20b42e893369fa23f9627ddf9ecb5d13935e6b71e978ee9df8176aa43b';
const ORCHESTRATOR_AGENT_VERSION = '083';
const ORCHESTRATOR_AGENT_CHECKSUM = 'cc442697e8d51cb13e9524f35668da8fd38ac29c6b295a4991361ef8ba28f29d';
const USER_BOT_LOG_VERSION = '050';
const USER_BOT_LOG_CHECKSUM = 'ce8a1fc0ccf5a5d7924ac13e82af2e5edaefdd7ad9cf1203884dc16d84878f25';
export const ALLOW_NEWER_MIGRATIONS = true;
const COMPATIBLE_SCHEMAS = new Map([
  [RESTART_QUERY_VERSION, RESTART_QUERY_CHECKSUM],
  [ACTION_QUERY_VERSION, ACTION_QUERY_CHECKSUM],
  [AGENT_CHAT_VERSION, AGENT_CHAT_CHECKSUM],
  [LOCAL_AGENT_ACTIVATION_VERSION, LOCAL_AGENT_ACTIVATION_CHECKSUM],
  [CHAT_CREATION_LINKS_VERSION, CHAT_CREATION_LINKS_CHECKSUM],
  [GROUP_COMPLETION_VERSION, GROUP_COMPLETION_CHECKSUM],
  [LARK_USER_EMAIL_CACHE_VERSION, LARK_USER_EMAIL_CACHE_CHECKSUM],
  [TEAM_DIGITAL_EMPLOYEE_CONFIG_VERSION, TEAM_DIGITAL_EMPLOYEE_CONFIG_CHECKSUM],
  [TEAM_ORCHESTRATOR_VERSION, TEAM_ORCHESTRATOR_CHECKSUM],
  [SCHEDULED_TASK_INTERVAL_VERSION, SCHEDULED_TASK_INTERVAL_CHECKSUM],
  [ORCHESTRATOR_APPROVAL_VERSION, ORCHESTRATOR_APPROVAL_CHECKSUM],
  [AGENT_TASK_DISPATCH_VERSION, AGENT_TASK_DISPATCH_CHECKSUM],
  [AGENT_BOUND_WORKSPACE_VERSION, AGENT_BOUND_WORKSPACE_CHECKSUM],
  [WEB_AGENT_WORKSPACE_VERSION, WEB_AGENT_WORKSPACE_CHECKSUM],
  [DESKTOP_SCHEMA_VERSION, DESKTOP_SCHEMA_CHECKSUM],
  ['019', 'c9d1e1d6e236914ec183b315514541f4af33b7c084d002d6a48745ff33fd7ad8'],
  ['020', '4ab5e47e3f51485e254b213296a61be39bd1a50434586396d1e6eb9751eec7e9'],
  ['021', '2074533a53eed2407841099be001e6fa5e056d703db81a60b0b3eb519de60d7c'],
  ['022', 'c971f8259c4b293074caf8274ba78bae893541ca1fa2f22bae72b2a9234bf5a7'],
  ['023', 'd81fe66f9aae31adc28933c3f58590c1d8eb856f35d2c956b0818869079cf726'],
  ['024', '44e370b46e4a07380fdb180d766516f14f29dcf46cd82518e67021cab0c1d589'],
  ['025', '758d3ddbae8f62476865420f9f362db7bc956951443ae429cac8d9593ba3db0e'],
  ['035', '82b613cae0117293de2220403d4e5fc20a281af902f0cf7bbf79df70e23eee98'],
  ['036', 'c1d5a6fb4e62cff76824c3487df4e7de7f1efde65c06192fd44e7d166b1e00cd'],
  ['037', '561310a4eac0d8ae96300bf2fce7e3a5c17e82afef06134d7647645fab59d24f'],
  ['038', '625ec38cfb98a7ab7127ebf0197979a91c85c65dc332a8b8c7736671486f3c8d'],
  ['044', 'f0bf6acab52accc8d29b17e5a37216b6ed2f4bcd5bb93526ba57fcf20467ae90'],
  ['049', 'd4117ce17b029559f48cc0b7364670fb663bbd2b3ef1ff8148ba8d918f4db446'],
  ['050', '847a981416fdd4feb18ec37b63db0b95df8abcb39e191b515e8943be8ff38723'],
  ['052', 'b668073c734799d57796e719ac0b46963961e84ea3f441cc58ef6f626c5306e1'],
  ['053', 'e57a41a0d938a2f7013fd7f5a542901ed276fa2db28e674c3fc03e9f33534253'],
  ['054', 'cce4468c56b5f8a2fbcca15ec36334c9476391b2152a9f74301f9dcabe42ac53'],
  [PREVIOUS_VERSION, PREVIOUS_CHECKSUM],
  [ORCHESTRATOR_AGENT_VERSION, ORCHESTRATOR_AGENT_CHECKSUM],
  ['084', 'b999edfe6f3a1243234d03f37fcaf397c2b3fbca3fb479d1afcc943ce94838e8'],
  ['085', '5c6171aa12e7b81ade210592f7d726eade8296f601b733adf37eb4d982d40c45'],
  ['086', 'b62719b55ade1e71215628c26ede40ab09a7581f235b6b6778a627ea7246d4d1'],
  ['087', '5cd818f90ecc6128f261ae5f73835c5f977505f3d754e83fc355126595f99f5a'],
  ['088', 'e075c2e35d43a8773da32c1eac8d85f8823d5d58ee783e57d0181944c3199340'],
  [EXPECTED_VERSION, EXPECTED_CHECKSUM],
]);
interface SchemaMigrationRow {
  version: string;
  checksum: string;
}

const SUBAGENT_RESUME_VERSION = '057';
const SUBAGENT_RESUME_CHECKSUM = '6345d0d84a32df49982a505e99a3893dae27582c919bf20bd01a69d8ea962598';
let subagentResumeReady = false;

/** An absent additive migration must not break the legacy dispatch/callback chain. */
export async function subagentResumeSchemaAvailable(): Promise<boolean> {
  if (subagentResumeReady) return true;
  const migration = await migrationByVersion(SUBAGENT_RESUME_VERSION);
  if (!migration) return false;
  if (migration.checksum !== SUBAGENT_RESUME_CHECKSUM) throw new Error('Subagent resume schema checksum mismatch');
  subagentResumeReady = true;
  return true;
}

export async function ensureSubagentResumeSchema(): Promise<void> {
  if (!await subagentResumeSchemaAvailable()) throw new Error('Subagent 续聊需要 Weacon schema migration 057');
}

let weaconSchema: Promise<void> | undefined;
let chatMessageQueueSchema: Promise<void> | undefined;
let claudeAutoContinueSchema: Promise<void> | undefined;
let userBotGlobalPromptSchema: Promise<void> | undefined;
let userAgentConfigSchema: Promise<void> | undefined;
let taskArchiveSchema: Promise<void> | undefined;
let devboxSharingSchema: Promise<void> | undefined;
let webhookAuditSchema: Promise<void> | undefined;
let agentWsSchema: Promise<void> | undefined;
let userBotLogSchema: Promise<void> | undefined;
let userBotPlatformButtonStyleSchema: Promise<void> | undefined;

async function latestMigration(): Promise<SchemaMigrationRow | null> {
  return queryOneWeaconRow<SchemaMigrationRow>(
    `SELECT version, checksum
       FROM weacon_schema_migrations
      ORDER BY applied_at DESC, version DESC
      LIMIT 1`,
  );
}

async function migrationByVersion(version: string, tx?: WeaconTransaction): Promise<SchemaMigrationRow | null> {
  const queryOne = tx ? tx.queryOne.bind(tx) : queryOneWeaconRow;
  return queryOne<SchemaMigrationRow>(
    'SELECT version, checksum FROM weacon_schema_migrations WHERE version = ?',
    [version],
  );
}

let agentTaskDispatchReady = false;
export async function agentTaskDispatchSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (agentTaskDispatchReady) return true;
  const migration = await migrationByVersion(AGENT_TASK_DISPATCH_VERSION, tx);
  if (!migration) return false;
  if (migration.checksum !== AGENT_TASK_DISPATCH_CHECKSUM) throw new Error('Agent Task dispatch schema checksum mismatch');
  agentTaskDispatchReady = true;
  return true;
}

let orcaDispatchReady = false;
export async function orcaDispatchSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (orcaDispatchReady) return true;
  const migration = await migrationByVersion('089', tx);
  if (!migration) return false;
  if (migration.checksum !== 'ba64a46fee5653436a16d22c54f7deb74c0feadb1d5e042c84d73c1c08dffcc9') throw new Error('Orca dispatch schema checksum mismatch');
  orcaDispatchReady = true;
  return true;
}

let orcaSchema: Promise<void> | undefined;
export function ensureOrcaSchema(): Promise<void> {
  orcaSchema ??= assertAppliedMigration('Orca 连接器', '089', 'ba64a46fee5653436a16d22c54f7deb74c0feadb1d5e042c84d73c1c08dffcc9')
    .catch((error: unknown) => { orcaSchema = undefined; throw error; });
  return orcaSchema;
}

let personalApprovalsReady = false;
export async function personalApprovalsSchemaAvailable(): Promise<boolean> {
  if (personalApprovalsReady) return true;
  const migration = await migrationByVersion('087');
  if (!migration) return false;
  if (migration.checksum !== '5cd818f90ecc6128f261ae5f73835c5f977505f3d754e83fc355126595f99f5a') {
    throw new Error('Personal approvals schema checksum mismatch');
  }
  personalApprovalsReady = true;
  return true;
}

let agentDevboxGrantsReady = false;
export async function agentDevboxGrantsSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (agentDevboxGrantsReady) return true;
  const migration = await migrationByVersion('086', tx);
  if (!migration) return false;
  if (migration.checksum !== 'b62719b55ade1e71215628c26ede40ab09a7581f235b6b6778a627ea7246d4d1') {
    throw new Error('Agent DevBox grants schema checksum mismatch');
  }
  agentDevboxGrantsReady = true;
  return true;
}

let agentBoundWorkspaceReady = false;
export async function agentBoundWorkspaceSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (agentBoundWorkspaceReady) return true;
  const migration = await migrationByVersion(AGENT_BOUND_WORKSPACE_VERSION, tx);
  if (!migration) return false;
  if (migration.checksum !== AGENT_BOUND_WORKSPACE_CHECKSUM) throw new Error('Agent bound workspace schema checksum mismatch');
  agentBoundWorkspaceReady = true;
  return true;
}

let webAgentWorkspaceReady = false;
export async function webAgentWorkspaceSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (webAgentWorkspaceReady) return true;
  const migration = await migrationByVersion(WEB_AGENT_WORKSPACE_VERSION, tx);
  if (!migration) return false;
  if (migration.checksum !== WEB_AGENT_WORKSPACE_CHECKSUM) throw new Error('Web Agent workspace schema checksum mismatch');
  webAgentWorkspaceReady = true;
  return true;
}

let orchestratorAgentReady = false;
export async function orchestratorAgentSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (orchestratorAgentReady) return true;
  const migration = await migrationByVersion(ORCHESTRATOR_AGENT_VERSION, tx);
  if (!migration) return false;
  if (migration.checksum !== ORCHESTRATOR_AGENT_CHECKSUM) throw new Error('Orchestrator Agent schema checksum mismatch');
  orchestratorAgentReady = true;
  return true;
}

async function assertAppliedMigration(feature: string, version: string, checksum: string, tx?: WeaconTransaction): Promise<void> {
  const migration = await migrationByVersion(version, tx);
  if (!migration || migration.checksum !== checksum) {
    throw new Error(`${feature}需要 Weacon schema migration ${version}/${checksum}`);
  }
}

async function assertWeaconSchema(): Promise<void> {
  const migration = await latestMigration();
  if (!migration) throw new Error('Weacon RDS schema is not initialized');
  const knownChecksum = COMPATIBLE_SCHEMAS.get(migration.version);
  if (knownChecksum && knownChecksum !== migration.checksum) {
    throw new Error(
      `Weacon RDS schema checksum mismatch at ${migration.version}: expected ${knownChecksum}, got ${migration.checksum}`,
    );
  }
  if (!/^\d+$/.test(migration.version) || Number(migration.version) < Number(EXPECTED_VERSION)) {
    throw new Error(`Weacon RDS schema ${EXPECTED_VERSION}/${EXPECTED_CHECKSUM} 尚未应用`);
  }
  await assertAppliedMigration('Weacon Platform', EXPECTED_VERSION, EXPECTED_CHECKSUM);
}

let desktopLoginSchema: Promise<void> | undefined;

export function ensureDesktopLoginSchema(): Promise<void> {
  desktopLoginSchema ??= assertAppliedMigration('桌面登录', DESKTOP_SCHEMA_VERSION, DESKTOP_SCHEMA_CHECKSUM)
    .catch((error: unknown) => { desktopLoginSchema = undefined; throw error; });
  return desktopLoginSchema;
}

export async function desktopTerminalSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  const migration = await migrationByVersion(DESKTOP_SCHEMA_VERSION, tx);
  return migration?.checksum === DESKTOP_SCHEMA_CHECKSUM;
}

/** Process-wide, read-only schema gate. Runtime requests never execute DDL. */
export function ensureWeaconSchema(): Promise<void> {
  weaconSchema ??= assertWeaconSchema().catch((error: unknown) => {
    weaconSchema = undefined;
    throw error;
  });
  return weaconSchema;
}

export function ensureUserBotPlatformButtonStyleSchema(): Promise<void> {
  userBotPlatformButtonStyleSchema ??= assertAppliedMigration('群聊进入平台按钮样式', '052', 'b668073c734799d57796e719ac0b46963961e84ea3f441cc58ef6f626c5306e1').catch((error: unknown) => {
    userBotPlatformButtonStyleSchema = undefined;
    throw error;
  });
  return userBotPlatformButtonStyleSchema;
}

/** Feature-local gate: existing transports do not require the WS tables. */
export function ensureAgentWsSchema(): Promise<void> {
  agentWsSchema ??= assertAppliedMigration('Agent WS', AGENT_WS_VERSION, AGENT_WS_CHECKSUM).catch((error: unknown) => {
    agentWsSchema = undefined;
    throw error;
  });
  return agentWsSchema;
}

export const ensureReliabilitySchema = ensureWeaconSchema;

let restartQuerySchema: Promise<void> | undefined;
/** Index-dependent reads must never silently fall back to a history scan. */
export function ensureRestartQuerySchema(): Promise<void> {
  restartQuerySchema ??= ensureWeaconSchema()
    .then(() => assertAppliedMigration('重启查询索引', RESTART_QUERY_VERSION, RESTART_QUERY_CHECKSUM))
    .catch((error: unknown) => { restartQuerySchema = undefined; throw error; });
  return restartQuerySchema;
}

let actionQuerySchema: Promise<void> | undefined;
export function ensureActionQuerySchema(): Promise<void> {
  actionQuerySchema ??= ensureWeaconSchema()
    .then(() => assertAppliedMigration('Action 清理和历史索引', ACTION_QUERY_VERSION, ACTION_QUERY_CHECKSUM))
    .catch((error: unknown) => { actionQuerySchema = undefined; throw error; });
  return actionQuerySchema;
}
export const ensureAgentNameSchema = ensureWeaconSchema;
export const ensureAgentRuntimeSchema = ensureWeaconSchema;
export const ensureTeamSchema = ensureWeaconSchema;
export const ensureTaskRequirementSchema = ensureWeaconSchema;

let meegoLinkSourceSchema: Promise<void> | undefined;
export function ensureMeegoLinkSourceSchema(): Promise<void> {
  meegoLinkSourceSchema ??= assertAppliedMigration('Meego 关联来源', '085', '5c6171aa12e7b81ade210592f7d726eade8296f601b733adf37eb4d982d40c45')
    .catch((error: unknown) => { meegoLinkSourceSchema = undefined; throw error; });
  return meegoLinkSourceSchema;
}

let workspaceCreateSchema: Promise<void> | undefined;
export function ensureWorkspaceCreateSchema(): Promise<void> {
  workspaceCreateSchema ??= assertAppliedMigration('CLI 创建请求回执', '084', 'b999edfe6f3a1243234d03f37fcaf397c2b3fbca3fb479d1afcc943ce94838e8')
    .catch((error: unknown) => { workspaceCreateSchema = undefined; throw error; });
  return workspaceCreateSchema;
}

/** Feature gate for the durable chat queue introduced by migration 024. */
export function ensureChatMessageQueueSchema(): Promise<void> {
  chatMessageQueueSchema ??= assertAppliedMigration('待发送队列', '024', '44e370b46e4a07380fdb180d766516f14f29dcf46cd82518e67021cab0c1d589').catch((error: unknown) => {
    chatMessageQueueSchema = undefined;
    throw error;
  });
  return chatMessageQueueSchema;
}

export function ensureClaudeAutoContinueSchema(): Promise<void> {
  claudeAutoContinueSchema ??= assertAppliedMigration('Claude 自动续连', '024', '44e370b46e4a07380fdb180d766516f14f29dcf46cd82518e67021cab0c1d589').catch((error: unknown) => {
    claudeAutoContinueSchema = undefined;
    throw error;
  });
  return claudeAutoContinueSchema;
}

export function ensureUserBotGlobalPromptSchema(): Promise<void> {
  userBotGlobalPromptSchema ??= assertAppliedMigration('User Bot 全局 System Prompt', '025', '758d3ddbae8f62476865420f9f362db7bc956951443ae429cac8d9593ba3db0e').catch((error: unknown) => {
    userBotGlobalPromptSchema = undefined;
    throw error;
  });
  return userBotGlobalPromptSchema;
}

export function ensureUserAgentConfigSchema(): Promise<void> {
  userAgentConfigSchema ??= assertAppliedMigration('Agent 管理', '025', '758d3ddbae8f62476865420f9f362db7bc956951443ae429cac8d9593ba3db0e').catch((error: unknown) => {
    userAgentConfigSchema = undefined;
    throw error;
  });
  return userAgentConfigSchema;
}

export function ensureTaskArchiveSchema(): Promise<void> {
  taskArchiveSchema ??= assertAppliedMigration('任务异步归档', '035', '82b613cae0117293de2220403d4e5fc20a281af902f0cf7bbf79df70e23eee98').catch((error: unknown) => {
    taskArchiveSchema = undefined;
    throw error;
  });
  return taskArchiveSchema;
}

export function ensureDevboxSharingSchema(): Promise<void> {
  devboxSharingSchema ??= assertAppliedMigration('团队共享 DevBox', '037', '561310a4eac0d8ae96300bf2fce7e3a5c17e82afef06134d7647645fab59d24f').catch((error: unknown) => {
    devboxSharingSchema = undefined;
    throw error;
  });
  return devboxSharingSchema;
}

export function ensureWebhookAuditSchema(): Promise<void> {
  webhookAuditSchema ??= assertAppliedMigration('Webhook 日志', '038', '625ec38cfb98a7ab7127ebf0197979a91c85c65dc332a8b8c7736671486f3c8d').catch((error: unknown) => {
    webhookAuditSchema = undefined;
    throw error;
  });
  return webhookAuditSchema;
}
export function ensureUserBotLogSchema(): Promise<void> {
  userBotLogSchema ??= assertAppliedMigration('User Bot 诊断日志', USER_BOT_LOG_VERSION, USER_BOT_LOG_CHECKSUM).catch((error: unknown) => {
    userBotLogSchema = undefined;
    throw error;
  });
  return userBotLogSchema;
}


/** Rolling-deploy capability gate for the column introduced by migration 039. */
export async function isTaskCreateRetrySchemaReady(tx?: WeaconTransaction): Promise<boolean> {
  await assertAppliedMigration('任务创建重试', '039', '0f01d4f2a3e489fd2829de2ac48333f534d57b2efff9217fb6576db316d2b945', tx);
  return true;
}

let userBotTopicSchema: Promise<void> | undefined;
export function ensureUserBotTopicSchema(): Promise<void> {
  userBotTopicSchema ??= assertAppliedMigration('话题群自动回复', '054', 'cce4468c56b5f8a2fbcca15ec36334c9476391b2152a9f74301f9dcabe42ac53').catch((error: unknown) => {
    userBotTopicSchema = undefined;
    throw error;
  });
  return userBotTopicSchema;
}

let chatDeliverySchema: Promise<void> | undefined;
/** Direct steering alone requires migration 056; normal sends retain their existing gate. */
export function ensureChatDeliverySchema(): Promise<void> {
  chatDeliverySchema ??= assertAppliedMigration('消息直接插入', '056', '51b0b45ea576e7f98364409da0c7097385219133ec0711bc63ccf91f2be702cc').catch((error: unknown) => {
    chatDeliverySchema = undefined;
    throw error;
  });
  return chatDeliverySchema;
}

let chatStatusSchema: Promise<void> | undefined;
export function ensureChatStatusSchema(): Promise<void> {
  chatStatusSchema ??= assertAppliedMigration('Chat 业务状态', '058', '3def49e152c8deaceb1fa1c69f38e9abb077a08e3c9abb95d696efd54901cd37').catch((error: unknown) => {
    chatStatusSchema = undefined;
    throw error;
  });
  return chatStatusSchema;
}

let groupInitializationSchema: Promise<void> | undefined;
const GROUP_INITIALIZATION_CHECKSUM = '3cfe68f6864d70823cca1d9c30de818fa29d1e871671cc0462f93008411c3755';
let groupInitializationReady = false;
export async function groupInitializationSchemaAvailable(): Promise<boolean> {
  if (groupInitializationReady) return true;
  const migration = await migrationByVersion('059');
  if (!migration) return false;
  if (migration.checksum !== GROUP_INITIALIZATION_CHECKSUM) throw new Error('群初始化 schema migration 059 checksum mismatch');
  groupInitializationReady = true;
  return true;
}
export function ensureGroupInitializationSchema(): Promise<void> {
  groupInitializationSchema ??= assertAppliedMigration('群聊工作环境初始化', '059', GROUP_INITIALIZATION_CHECKSUM).catch((error: unknown) => {
    groupInitializationSchema = undefined;
    throw error;
  });
  return groupInitializationSchema;
}

const USER_SESSION_REFERENCE_VERSION = '060';
const USER_SESSION_REFERENCE_CHECKSUM = '7b47dfda8bd62486dd4efe034c965a30ac1568a15d60ba75fd3949bb81efbaab';
let userSessionReferenceReady = false;

/** Additive capability gate: older deployments keep serving all existing features. */
export async function userSessionReferenceSchemaAvailable(): Promise<boolean> {
  if (userSessionReferenceReady) return true;
  const migration = await migrationByVersion(USER_SESSION_REFERENCE_VERSION);
  if (!migration) return false;
  if (migration.checksum !== USER_SESSION_REFERENCE_CHECKSUM) throw new Error('User session reference schema checksum mismatch');
  userSessionReferenceReady = true;
  return true;
}

export async function ensureUserSessionReferenceSchema(): Promise<void> {
  if (!await userSessionReferenceSchemaAvailable()) throw new Error('User 会话引用需要 Weacon schema migration 060');
}

const SUBAGENT_NOTIFICATION_VERSION = '060';
const SUBAGENT_NOTIFICATION_CHECKSUM = '7b47dfda8bd62486dd4efe034c965a30ac1568a15d60ba75fd3949bb81efbaab';
let subagentNotificationReady = false;

export async function subagentNotificationSchemaAvailable(): Promise<boolean> {
  if (subagentNotificationReady) return true;
  const migration = await migrationByVersion(SUBAGENT_NOTIFICATION_VERSION);
  if (!migration) return false;
  if (migration.checksum !== SUBAGENT_NOTIFICATION_CHECKSUM) throw new Error('Subagent notification outbox schema checksum mismatch');
  subagentNotificationReady = true;
  return true;
}

export async function ensureSubagentNotificationSchema(): Promise<void> {
  if (!await subagentNotificationSchemaAvailable()) throw new Error('Subagent 通知队列需要 Weacon schema migration 060');
}

export async function codexApiSchemaAvailable(): Promise<boolean> {
  const migration = await migrationByVersion('061');
  if (!migration) return false;
  if (migration.checksum !== 'babc56794a4d3e2e5ac91a4faab296c98165981d71cab439df5f31761dfa543d') {
    throw new Error('Codex API schema checksum mismatch');
  }
  return true;
}

let agentRuntimeSnapshotSchema: Promise<void> | undefined;
/** Only complete activeChatIds reports may renew this feature's snapshot lease. */
export function ensureAgentRuntimeSnapshotSchema(): Promise<void> {
  agentRuntimeSnapshotSchema ??= assertAppliedMigration('Agent 运行状态快照', '062', '8104e4e5c61ddb4e279a3e994d2f6bfe04938c32ab68210643a4da15992d6a60').catch((error: unknown) => {
    agentRuntimeSnapshotSchema = undefined;
    throw error;
  });
  return agentRuntimeSnapshotSchema;
}

let scheduledTaskTriggerReady = false;
export async function scheduledTaskTriggerSchemaAvailable(): Promise<boolean> {
  if (scheduledTaskTriggerReady) return true;
  const migration = await migrationByVersion('062');
  if (!migration) return false;
  if (migration.checksum !== '8104e4e5c61ddb4e279a3e994d2f6bfe04938c32ab68210643a4da15992d6a60') {
    throw new Error('Scheduled task trigger schema checksum mismatch');
  }
  scheduledTaskTriggerReady = true;
  return true;
}

export async function ensureScheduledTaskTriggerSchema(): Promise<void> {
  if (!await scheduledTaskTriggerSchemaAvailable()) throw new Error('立即触发需要 Weacon schema migration 062');
}

let chatSharingReady = false;
/** Sharing is additive; missing migration must not interrupt existing chats. */
export async function chatSharingSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (chatSharingReady) return true;
  const migration = await migrationByVersion('063', tx);
  if (!migration) return false;
  if (migration.checksum !== '0232813911d46337f4fd952ed669a598d75413bc4f66491dfe7b7ec69d37c00a') {
    throw new Error('Chat sharing schema checksum mismatch');
  }
  chatSharingReady = true;
  return true;
}

export async function ensureChatSharingSchema(): Promise<void> {
  if (!await chatSharingSchemaAvailable()) throw new Error('分享续聊需要 Weacon schema migration 063');
}

let chatMessageOriginsReady = false;
/** Optional expansion: old ordinary messages work without source metadata. */
export async function chatMessageOriginsSchemaAvailable(): Promise<boolean> {
  if (chatMessageOriginsReady) return true;
  const migration = await migrationByVersion('064');
  if (!migration) return false;
  if (migration.checksum !== 'ce41cc38fa1dbd65cec48b2111312b29b736e790b613093aa644d56837a8fe17') throw new Error('Chat message origins schema checksum mismatch');
  chatMessageOriginsReady = true;
  return true;
}

export async function ensureChatMessageOriginsSchema(): Promise<void> {
  if (!await chatMessageOriginsSchemaAvailable()) throw new Error('跨对话来源需要 Weacon schema migration 064');
}

let chatLineageSchema: Promise<void> | undefined;
export function ensureChatLineageMessageSchema(): Promise<void> {
  chatLineageSchema ??= Promise.all([
    ensureChatSharingSchema(), ensureChatMessageOriginsSchema(), ensureChatMessageQueueSchema(), ensureChatDeliverySchema(),
    assertAppliedMigration('调用链消息来源索引', '089', 'ba64a46fee5653436a16d22c54f7deb74c0feadb1d5e042c84d73c1c08dffcc9'),
  ]).then(() => {}).catch((error: unknown) => { chatLineageSchema = undefined; throw error; });
  return chatLineageSchema;
}

let botContextReady = false;
export async function botContextSchemaAvailable(): Promise<boolean> {
  if (botContextReady) return true;
  const migration = await migrationByVersion('065');
  if (!migration) return false;
  if (migration.checksum !== '14e523f2bdeec84f7dde8369f7b049c9a8d0cea063be2ce7d69c1cc63d35fa5e') throw new Error('Bot context schema checksum mismatch');
  botContextReady = true;
  return true;
}

let groupEnvironmentReady = false;
export async function groupEnvironmentSchemaAvailable(): Promise<boolean> {
  if (groupEnvironmentReady) return true;
  const migration = await migrationByVersion('065');
  if (!migration) return false;
  if (migration.checksum !== '14e523f2bdeec84f7dde8369f7b049c9a8d0cea063be2ce7d69c1cc63d35fa5e') throw new Error('群初始化运行环境 schema migration 065 checksum mismatch');
  groupEnvironmentReady = true;
  return true;
}

export async function ensureGroupEnvironmentSchema(): Promise<void> {
  if (!await groupEnvironmentSchemaAvailable()) throw new Error('选择群聊运行环境需要 Weacon schema migration 065');
}

let targetNotifyReady = false;
export async function targetNotifySchemaAvailable(): Promise<boolean> {
  if (targetNotifyReady) return true;
  const migration = await migrationByVersion('066');
  if (!migration) return false;
  if (migration.checksum !== 'e50f28acc4598448d0ce0604e3bfd1135636f1758a29477ea487ea90cc39ed00') throw new Error('主 Bot 通知 schema migration 066 checksum mismatch');
  targetNotifyReady = true;
  return true;
}
export async function ensureTargetNotifySchema(): Promise<void> {
  if (!await targetNotifySchemaAvailable()) throw new Error('主 Bot 指定收件人通知需要 Weacon schema migration 066');
}

let digitalEmployeesReady = false;
/** Optional expansion: ordinary Bot messages continue without this migration. */
export async function digitalEmployeesSchemaAvailable(): Promise<boolean> {
  if (digitalEmployeesReady) return true;
  const migration = await migrationByVersion('066');
  if (!migration) return false;
  if (migration.checksum !== 'e50f28acc4598448d0ce0604e3bfd1135636f1758a29477ea487ea90cc39ed00') throw new Error('数字员工 schema migration 066 checksum mismatch');
  digitalEmployeesReady = true;
  return true;
}

export async function ensureDigitalEmployeesSchema(): Promise<void> {
  if (!await digitalEmployeesSchemaAvailable()) throw new Error('数字员工配置需要 Weacon schema migration 066');
}

let digitalEmployeePrincipalsReady = false;
/** Activation gate: all Bot consumers must understand v2 delegation before 067. */
export async function digitalEmployeePrincipalsSchemaAvailable(): Promise<boolean> {
  if (digitalEmployeePrincipalsReady) return true;
  if (!await digitalEmployeesSchemaAvailable()) return false;
  const migration = await migrationByVersion('067');
  if (!migration) return false;
  if (migration.checksum !== '0bec3d718fbe480e4700df00c32edb45ba4b0a015ab5bc1658ca747cf0a76b66') throw new Error('数字员工身份 schema migration 067 checksum mismatch');
  digitalEmployeePrincipalsReady = true;
  return true;
}


let localChatsReady = false;
/** Optional expansion: existing managed tasks never require this schema. */
export async function localChatsSchemaAvailable(): Promise<boolean> {
  if (localChatsReady) return true;
  const migration = await migrationByVersion('068');
  if (!migration) return false;
  if (migration.checksum !== 'e7303817ebbb60007422fa10444b556dcffa00c3d790082da85427d992c55038') {
    throw new Error('Local terminal chats schema checksum mismatch');
  }
  localChatsReady = true;
  return true;
}

export async function ensureLocalChatsSchema(): Promise<void> {
  if (!await localChatsSchemaAvailable()) throw new Error('本地终端对话需要 Weacon schema migration 068');
}

let localChatDeliverySchema: Promise<void> | undefined;
export function ensureLocalChatDeliverySchema(): Promise<void> {
  localChatDeliverySchema ??= assertAppliedMigration('本地对话完成通知', '088', 'e075c2e35d43a8773da32c1eac8d85f8823d5d58ee783e57d0181944c3199340')
    .catch((error: unknown) => { localChatDeliverySchema = undefined; throw error; });
  return localChatDeliverySchema;
}

let temporaryChatsReady = false;
/** Optional expansion: ordinary chats do not depend on the temporary slot table. */
export async function temporaryChatSchemaAvailable(): Promise<boolean> {
  if (temporaryChatsReady) return true;
  const migration = await migrationByVersion('069');
  if (!migration) return false;
  if (migration.checksum !== '01faefa80eab09f177a9f8b5c0cd878bb1018038fcdca2b3ac6dab68768b2a33') {
    throw new Error('Temporary chat schema checksum mismatch');
  }
  temporaryChatsReady = true;
  return true;
}

export async function ensureTemporaryChatSchema(): Promise<void> {
  if (!await temporaryChatSchemaAvailable()) throw new Error('临时对话需要 Weacon schema migration 069');
}

let chatTemporaryReady = false;
/** Additive per-main-Chat slots. Legacy Task slots remain readable during rollout. */
export async function chatTemporarySchemaAvailable(): Promise<boolean> {
  if (chatTemporaryReady) return true;
  const migration = await migrationByVersion('070');
  if (!migration) return false;
  if (migration.checksum !== 'ab3f849e12bbc208b6b33ecd893c60a623864321ffe2473750c6ed9aee54ffaf') {
    throw new Error('Chat temporary schema checksum mismatch');
  }
  chatTemporaryReady = true;
  return true;
}

export async function ensureChatTemporarySchema(): Promise<void> {
  if (!await chatTemporarySchemaAvailable()) throw new Error('按主对话独立的临时对话需要 Weacon schema migration 070');
}


let localFolderArchiveBridgeReady = false;
/** Bridge reads work with either schema; activation is a separate deployment step. */
export async function localFolderArchiveBridgeAvailable(): Promise<boolean> {
  if (localFolderArchiveBridgeReady) return true;
  const migration = await migrationByVersion('072');
  if (!migration) return false;
  if (migration.checksum !== '5d84ab3303bddef5e45cd6c4cce9946d015bfc826ed7aa026e8284688174d15a') {
    throw new Error('Local folder archive bridge schema checksum mismatch');
  }
  localFolderArchiveBridgeReady = true;
  return true;
}

let localFolderArchiveReady = false;
export async function localFolderArchiveSchemaAvailable(): Promise<boolean> {
  if (localFolderArchiveReady) return true;
  if (!await localFolderArchiveBridgeAvailable()) return false;
  const migration = await migrationByVersion('073');
  if (!migration) return false;
  if (migration.checksum !== 'df4b33cfc4c2436e0b25ded9ce5f1a8b5d12065ad6c477efe620487eb18e7f5b') {
    throw new Error('Local folder archive activation schema checksum mismatch');
  }
  localFolderArchiveReady = true;
  return true;
}

let agentChatSchemaReady = false;
export async function agentChatSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (agentChatSchemaReady) return true;
  const migration = await migrationByVersion(AGENT_CHAT_VERSION, tx);
  if (!migration) return false;
  if (migration.checksum !== AGENT_CHAT_CHECKSUM) throw new Error('Agent 对话 schema checksum mismatch');
  agentChatSchemaReady = true;
  return true;
}

let localAgentActivationsReady = false;
export async function localAgentActivationsSchemaAvailable(): Promise<boolean> {
  if (localAgentActivationsReady) return true;
  const migration = await migrationByVersion(LOCAL_AGENT_ACTIVATION_VERSION);
  if (!migration) return false;
  if (migration.checksum !== LOCAL_AGENT_ACTIVATION_CHECKSUM) throw new Error('Local Agent activation schema checksum mismatch');
  localAgentActivationsReady = await localChatsSchemaAvailable() && await agentChatSchemaAvailable();
  return localAgentActivationsReady;
}

let chatCreationLinksReady = false;
export async function chatCreationLinksSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (chatCreationLinksReady) return true;
  const migration = await migrationByVersion(CHAT_CREATION_LINKS_VERSION, tx);
  if (!migration) return false;
  if (migration.checksum !== CHAT_CREATION_LINKS_CHECKSUM) throw new Error('Chat creation links schema checksum mismatch');
  chatCreationLinksReady = true;
  return true;
}

let groupCompletionReady = false;
export async function groupCompletionSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (groupCompletionReady) return true;
  const migration = await migrationByVersion(GROUP_COMPLETION_VERSION, tx);
  if (!migration) return false;
  if (migration.checksum !== GROUP_COMPLETION_CHECKSUM) throw new Error('Group Bot completion outbox schema checksum mismatch');
  groupCompletionReady = true;
  return true;
}

let larkUserEmailCacheReady = false;
export async function larkUserEmailCacheSchemaAvailable(): Promise<boolean> {
  if (larkUserEmailCacheReady) return true;
  const migration = await migrationByVersion(LARK_USER_EMAIL_CACHE_VERSION);
  if (!migration) return false;
  if (migration.checksum !== LARK_USER_EMAIL_CACHE_CHECKSUM) throw new Error('Lark user email cache schema checksum mismatch');
  larkUserEmailCacheReady = true;
  return true;
}

let teamDigitalEmployeeConfigReady = false;
export async function teamDigitalEmployeeConfigSchemaAvailable(): Promise<boolean> {
  if (teamDigitalEmployeeConfigReady) return true;
  const migration = await migrationByVersion(TEAM_DIGITAL_EMPLOYEE_CONFIG_VERSION);
  if (!migration) return false;
  if (migration.checksum !== TEAM_DIGITAL_EMPLOYEE_CONFIG_CHECKSUM) {
    throw new Error('Team digital employee configuration schema checksum mismatch');
  }
  teamDigitalEmployeeConfigReady = true;
  return true;
}

let teamOrchestratorReady = false;
export async function teamOrchestratorSchemaAvailable(tx?: WeaconTransaction): Promise<boolean> {
  if (teamOrchestratorReady) return true;
  const migration = await migrationByVersion(TEAM_ORCHESTRATOR_VERSION, tx);
  if (!migration) return false;
  if (migration.checksum !== TEAM_ORCHESTRATOR_CHECKSUM) throw new Error('Team Orchestrator schema checksum mismatch');
  teamOrchestratorReady = true;
  return true;
}

let scheduledTaskIntervalReady = false;
export async function scheduledTaskIntervalSchemaAvailable(): Promise<boolean> {
  if (scheduledTaskIntervalReady) return true;
  const migration = await migrationByVersion(SCHEDULED_TASK_INTERVAL_VERSION);
  if (!migration) return false;
  if (migration.checksum !== SCHEDULED_TASK_INTERVAL_CHECKSUM) throw new Error('定时任务间隔规则 schema checksum mismatch');
  scheduledTaskIntervalReady = true;
  return true;
}

let orchestratorApprovalReady = false;
export async function orchestratorApprovalSchemaAvailable(): Promise<boolean> {
  if (orchestratorApprovalReady) return true;
  const migration = await migrationByVersion(ORCHESTRATOR_APPROVAL_VERSION);
  if (!migration) return false;
  if (migration.checksum !== ORCHESTRATOR_APPROVAL_CHECKSUM) {
    throw new Error('Orchestrator approval schema checksum mismatch');
  }
  orchestratorApprovalReady = true;
  return true;
}

let desktopDeviceLinkReady = false;

export async function desktopDeviceLinkSchemaAvailable(): Promise<boolean> {
  if (desktopDeviceLinkReady) return true;
  const migration = await migrationByVersion(DESKTOP_SCHEMA_VERSION);
  desktopDeviceLinkReady = migration?.checksum === DESKTOP_SCHEMA_CHECKSUM;
  return desktopDeviceLinkReady;
}
