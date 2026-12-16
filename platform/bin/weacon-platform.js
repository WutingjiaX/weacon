import mysql from 'mysql2/promise';
import { databaseSettings } from '../module/db/settings.mjs';

export async function ensureDatabase() {
  const AGENT_WS_VERSION = '048';
  const AGENT_WS_CHECKSUM = '2b11c86f6a2af707b262a734fa8e7c1435543574d4544af53c0284d175db01d4';
  const PREVIOUS_VERSION = '057';
  const PREVIOUS_CHECKSUM = '6345d0d84a32df49982a505e99a3893dae27582c919bf20bd01a69d8ea962598';
  const EXPECTED_VERSION = '089';
  const EXPECTED_CHECKSUM = 'ba64a46fee5653436a16d22c54f7deb74c0feadb1d5e042c84d73c1c08dffcc9';
  const RUNTIME_SNAPSHOT_VERSION = '062';
  const RUNTIME_SNAPSHOT_CHECKSUM = '8104e4e5c61ddb4e279a3e994d2f6bfe04938c32ab68210643a4da15992d6a60';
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
  const ALLOW_NEWER_MIGRATIONS = true;
  const ORCHESTRATOR_AGENT_VERSION = '083';
  const ORCHESTRATOR_AGENT_CHECKSUM = 'cc442697e8d51cb13e9524f35668da8fd38ac29c6b295a4991361ef8ba28f29d';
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
  const assertCompatibleRows = (rows, label) => {
    const migration = rows[0];
    const knownChecksum = migration ? COMPATIBLE_SCHEMAS.get(migration.version) : undefined;
    if (!migration) throw new Error(`${label} schema is not initialized`);
    if (knownChecksum && knownChecksum !== migration.checksum) {
      throw new Error(`${label} schema checksum mismatch at ${migration.version}: expected ${knownChecksum}, got ${migration.checksum}`);
    }
    if (!/^\d+$/.test(migration.version) || Number(migration.version) < Number(EXPECTED_VERSION)) {
      throw new Error(`${label} schema ${EXPECTED_VERSION}/${EXPECTED_CHECKSUM} is not applied`);
    }
    const required = rows.find((row) => row.version === EXPECTED_VERSION);
    if (!required || required.checksum !== EXPECTED_CHECKSUM) {
      throw new Error(`${label} required migration mismatch: expected ${EXPECTED_VERSION}/${EXPECTED_CHECKSUM}`);
    }
    // This release consumes runtime_report_at on its existing report/chat/queue
    // paths. Reject candidates before starting them if the expansion is absent.
    const runtimeSnapshot = rows.find((row) => row.version === RUNTIME_SNAPSHOT_VERSION);
    if (!runtimeSnapshot || runtimeSnapshot.checksum !== RUNTIME_SNAPSHOT_CHECKSUM) {
      throw new Error(`${label} runtime snapshot migration mismatch: expected ${RUNTIME_SNAPSHOT_VERSION}/${RUNTIME_SNAPSHOT_CHECKSUM}`);
    }
    const restartQuery = rows.find((row) => row.version === RESTART_QUERY_VERSION);
    if (!restartQuery || restartQuery.checksum !== RESTART_QUERY_CHECKSUM) {
      throw new Error(`${label} restart query migration mismatch: expected ${RESTART_QUERY_VERSION}/${RESTART_QUERY_CHECKSUM}`);
    }
    const actionQuery = rows.find((row) => row.version === ACTION_QUERY_VERSION);
    if (!actionQuery || actionQuery.checksum !== ACTION_QUERY_CHECKSUM) {
      throw new Error(`${label} action query migration mismatch: expected ${ACTION_QUERY_VERSION}/${ACTION_QUERY_CHECKSUM}`);
    }
    if (process.env.WEACON_AGENT_WS_ENABLED === '1') {
      const agentWsMigration = rows.find((row) => row.version === AGENT_WS_VERSION);
      if (!agentWsMigration || agentWsMigration.checksum !== AGENT_WS_CHECKSUM) throw new Error('WebSocket schema mismatch');
    }
    return ALLOW_NEWER_MIGRATIONS;
  };
  const db = await mysql.createConnection(databaseSettings());
  try {
    const [rows] = await db.query('SELECT version, checksum FROM weacon_schema_migrations ORDER BY version DESC');
    assertCompatibleRows(rows, 'Weacon MySQL');
  } finally {
    await db.end();
  }
}
