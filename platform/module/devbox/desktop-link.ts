import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { queryOneWeaconRow, withWeaconTransaction, type WeaconTransaction } from '../rds';
import { desktopDeviceLinkSchemaAvailable, ensureAgentWsSchema } from '../rds/schema';
import { desktopEnvironment } from '../desktop/login-policy.mjs';
import { sessionSecret } from '../auth/config';
import { registerWsAgent } from '../agents/ws-channel';

const lease = 20;
type Agent = { owner_sso_id: string | null; device_type: string; transport_mode: string };
type Link = {
  agent_id: string; owner_sso_id: string; request_hash: string; key_value: string;
  agent_version: string; expires_at: Date; consumed_at: Date | null;
};
type Check = { agentId: string; binding?: string; port?: number };

export class DesktopLinkError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}

const hash = (input: string) => createHash('sha256').update(input).digest('hex');
const platform = () => desktopEnvironment(process.env.WEACON_DESKTOP_URL, process.env.NEXT_PUBLIC_BASE_PATH ?? '');
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export async function ensureDesktopDeviceLink(requireWS = true): Promise<string> {
  const environment = platform();
  if (!environment || !sessionSecret()) {
    throw new DesktopLinkError('DESKTOP_LINK_DISABLED', '当前平台未配置桌面建联', 503);
  }
  if (requireWS && process.env.WEACON_AGENT_WS_ENABLED !== '1') {
    throw new DesktopLinkError('DESKTOP_WS_DISABLED', '当前平台未开启 WebSocket 建联', 503);
  }
  if (!await desktopDeviceLinkSchemaAvailable()) {
    throw new DesktopLinkError('DESKTOP_LINK_DISABLED', '当前平台尚未启用桌面设备登记', 503);
  }
  await ensureAgentWsSchema();
  return environment;
}

export function parseDesktopDevice(value: unknown): Check {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DesktopLinkError('INVALID_DEVICE', '无效的本机设备信息', 400);
  const { agentId, binding, port } = value as Record<string, unknown>;
  if (typeof agentId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) {
    throw new DesktopLinkError('INVALID_DEVICE', '无效的本机设备标识', 400);
  }
  if (binding === undefined && port === undefined) return { agentId };
  if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)
      || (port !== undefined && (!Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535))) {
    throw new DesktopLinkError('INVALID_DEVICE', '无效的本机连接凭据', 400);
  }
  return { agentId, binding, ...(port === undefined ? {} : { port: Number(port) }) };
}

function checkOwner(agent: Agent | null, owner: string) {
  if (agent && agent.owner_sso_id !== owner) {
    throw new DesktopLinkError('DESKTOP_OWNER_CONFLICT', '本机设备已属于另一个 Weacon 账号');
  }
  if (agent && (agent.device_type !== 'local' || agent.transport_mode !== 'reverse-ws')) {
    throw new DesktopLinkError('DESKTOP_TRANSPORT_CONFLICT', '本机设备已有其他接入方式，请核对现有连接');
  }
}

function activeKey(tx: WeaconTransaction, agentId: string) {
  return tx.queryOne<{ key_value: string }>(`SELECT key_value FROM weacon_devbox_keys
    WHERE agent_id = ? AND consumed_at IS NOT NULL ORDER BY consumed_at DESC, id DESC LIMIT 1`, [agentId]);
}

export async function desktopDeviceStatus(owner: string, input: Check) {
  const environment = await ensureDesktopDeviceLink(!input.binding);
  const row = await queryOneWeaconRow<Agent & { key_value: string | null; port: number; online: number }>(
    `SELECT a.owner_sso_id, a.device_type, a.transport_mode, a.port, k.key_value,
      (c.status = 'connected' AND c.instance_id = a.instance_id
        AND c.last_heartbeat_at > CURRENT_TIMESTAMP(3) - INTERVAL ${lease} SECOND
        AND a.runtime_report_at >= c.connected_at
        AND a.runtime_report_at > CURRENT_TIMESTAMP(3) - INTERVAL ${lease} SECOND) AS online
       FROM weacon_agents a
       LEFT JOIN weacon_ws_connections c ON c.agent_id = a.agent_id
       LEFT JOIN weacon_devbox_keys k ON k.id = (SELECT id FROM weacon_devbox_keys
         WHERE agent_id = a.agent_id AND consumed_at IS NOT NULL ORDER BY consumed_at DESC, id DESC LIMIT 1)
       WHERE a.agent_id = ?`, [input.agentId],
  );
  checkOwner(row, owner);
  if (!row) return { state: 'new' };
  const bindingMatches = row.key_value && [environment, environment + '/'].some(url =>
    input.binding === hash(JSON.stringify([input.agentId, url, row.key_value])));
  if (input.binding && !bindingMatches) {
    throw new DesktopLinkError('DESKTOP_BINDING_CONFLICT', '本机 Agent 的绑定与平台当前记录不一致');
  }
  if (input.binding && row.key_value && row.port === input.port && Number(row.online) === 1) return { state: 'connected' };
  return { state: 'bound' };
}

function lockedAgent(tx: WeaconTransaction, agentId: string) {
  return tx.queryOne<Agent>(`SELECT owner_sso_id, device_type, transport_mode FROM weacon_agents WHERE agent_id = ? FOR UPDATE`, [agentId]);
}

export async function issueDesktopDeviceKey(owner: string, agentId: string, requestId: unknown, targetVersion: string | undefined) {
  await ensureDesktopDeviceLink();
  if (typeof requestId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)) {
    throw new DesktopLinkError('INVALID_DEVICE', '无效的建联请求', 400);
  }
  const requestHash = hash(requestId);
  return withWeaconTransaction(async (tx) => {
    const agent = await lockedAgent(tx, agentId);
    checkOwner(agent, owner);
    const row = await tx.queryOne<Link & { expired: number }>(
      'SELECT *, expires_at <= UTC_TIMESTAMP(3) AS expired FROM weacon_desktop_device_links WHERE agent_id = ? FOR UPDATE', [agentId],
    );
    if (agent) {
      if (row?.owner_sso_id !== owner || row.request_hash !== requestHash || !row.consumed_at
          || (await activeKey(tx, agentId))?.key_value !== row.key_value) {
        throw new DesktopLinkError('DESKTOP_ALREADY_BOUND', '本机已有绑定。请核对原有连接后重试');
      }
      return { key: row.key_value, agentVersion: row.agent_version };
    }
    if (row && !Number(row.expired)) {
      if (row.owner_sso_id !== owner || row.request_hash !== requestHash || row.consumed_at) {
        throw new DesktopLinkError('DESKTOP_LINK_PENDING', '本机已有待确认的建联请求');
      }
      return { key: row.key_value, agentVersion: row.agent_version };
    }
    if (row?.consumed_at || await activeKey(tx, agentId)) {
      throw new DesktopLinkError('DESKTOP_ALREADY_BOUND', '本机有历史绑定，请先核对设备归属');
    }
    if (!targetVersion || !stableVersion.test(targetVersion)) {
      throw new DesktopLinkError('DESKTOP_AGENT_VERSION', '平台未配置有效的 Agent 版本', 503);
    }
    const key = randomBytes(24).toString('base64url');
    await tx.execute(`INSERT INTO weacon_desktop_device_links
       (agent_id, owner_sso_id, request_hash, key_value, agent_version, expires_at)
       VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL 10 MINUTE)
       ON DUPLICATE KEY UPDATE owner_sso_id = VALUES(owner_sso_id), request_hash = VALUES(request_hash),
         key_value = VALUES(key_value), agent_version = VALUES(agent_version), expires_at = VALUES(expires_at)`,
    [agentId, owner, requestHash, key, targetVersion]);
    return { key, agentVersion: targetVersion };
  });
}

/** A pending desktop key can only establish its reserved device through the WS gateway. */
export async function registerDesktopWsLink(key: string, input: Omit<Parameters<typeof registerWsAgent>[0], 'ownerSsoId' | 'deviceType'>): Promise<boolean> {
  if (!key || !await desktopDeviceLinkSchemaAvailable()) return false;
  const initial = await queryOneWeaconRow<{ agent_id: string }>(
    'SELECT agent_id FROM weacon_desktop_device_links WHERE key_value = ?', [key],
  );
  if (!initial) return false;
  if (initial.agent_id !== input.agentId) throw new DesktopLinkError('DESKTOP_BINDING_CONFLICT', '桌面建联凭据与设备不匹配', 401);
  return withWeaconTransaction(async (tx) => {
    const agent = await lockedAgent(tx, input.agentId);
    const row = await tx.queryOne<Link & { expired: number }>(
      'SELECT *, expires_at <= UTC_TIMESTAMP(3) AS expired FROM weacon_desktop_device_links WHERE agent_id = ? AND key_value = ? FOR UPDATE',
      [input.agentId, key],
    );
    if (!row || (!row.consumed_at && Number(row.expired))) {
      throw new DesktopLinkError('DESKTOP_LINK_EXPIRED', '桌面建联凭据已过期', 401);
    }
    checkOwner(agent, row.owner_sso_id);
    if (row.consumed_at ? !agent || (await activeKey(tx, input.agentId))?.key_value !== key : Boolean(agent)) {
      throw new DesktopLinkError('DESKTOP_BINDING_CONFLICT', '本机已有其他设备绑定', 401);
    }
    if (!row.consumed_at) {
      await tx.execute(`INSERT INTO weacon_devbox_keys
         (key_value, owner_sso_id, expected_device_type, expires_at, consumed_at, agent_id)
         VALUES (?, ?, 'local', ?, UTC_TIMESTAMP(3), ?)`, [key, row.owner_sso_id, row.expires_at, input.agentId]);
      await tx.execute('UPDATE weacon_desktop_device_links SET consumed_at = UTC_TIMESTAMP(3) WHERE agent_id = ?', [input.agentId]);
    }
    await registerWsAgent({ ...input, ownerSsoId: row.owner_sso_id, deviceType: 'local' }, tx);
    return true;
  });
}
