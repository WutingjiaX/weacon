import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import { type WeaconTransaction, executeWeacon, queryWeaconRows, withWeaconTransaction } from '../rds';
import { ensureOrcaSchema, orcaDispatchSchemaAvailable } from '../rds/schema';
import { lockActiveTeamMember, requireActiveTeamMember } from '../teams/service';
import { OrcaError } from './errors';
import type { OrcaConnector, OrcaRegistration } from './types';

const token = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// A link and its worker credential must both remain tied to the original membership.
const activeOwner = `
  JOIN weacon_team_members m ON m.id = c.owner_member_id AND m.team_id = c.team_id AND m.role IN ('admin', 'member')
  JOIN weacon_teams t ON t.id = c.team_id AND t.archived_at IS NULL`;

export async function listConnectors(teamId: number, actor: string[]): Promise<OrcaConnector[]> {
  const role = await requireActiveTeamMember(teamId, actor);
  await ensureOrcaSchema();
  const dispatch = await orcaDispatchSchemaAvailable();
  const rows = await queryWeaconRows<{
    id: string; name: string; device: string; owner: string; online: number; dispatchEnabled: number; receiving: number; lastSeenAt: Date | string;
  }>(
    `SELECT c.id, c.bot_name AS name, c.device, m.user_id AS owner, c.last_seen_at AS lastSeenAt,
            ${dispatch ? 'r.grant_id IS NOT NULL AS dispatchEnabled, r.last_poll_at >= UTC_TIMESTAMP(3) - INTERVAL 60 SECOND AS receiving'
              : '0 AS dispatchEnabled, 0 AS receiving'},
            c.last_seen_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 60 SECOND)
            AND m.role IN ('admin', 'member') AS online
       FROM weacon_orca_connectors c
       JOIN weacon_team_members m ON m.id = c.owner_member_id AND m.team_id = c.team_id
       ${dispatch ? 'LEFT JOIN weacon_orca_receivers r ON r.connector_id = c.id' : ''}
      WHERE c.team_id = ? AND c.worker_hash IS NOT NULL
      ORDER BY c.bot_name, c.device, c.id`,
    [teamId],
  );
  return rows.map(row => ({
    ...row, online: Boolean(row.online), dispatchEnabled: !!row.dispatchEnabled, receiving: !!row.receiving && !!row.online, lastSeenAt: new Date(row.lastSeenAt).toISOString(),
    canRemove: role === 'admin' || (role === 'member' && actor.includes(row.owner)),
  }));
}

async function withWriter<T>(teamId: number, actor: string[], run: (
  tx: WeaconTransaction, memberId: number, admin: boolean,
) => Promise<T>) {
  await ensureOrcaSchema();
  return withWeaconTransaction(async tx => {
    const member = await lockActiveTeamMember(tx, teamId, actor);
    if (member.role === 'observer') throw new OrcaError('观察者只能查看连接', 403);
    return run(tx, member.id, member.role === 'admin');
  });
}

export function issueRegistration(teamId: number, actor: string[]): Promise<OrcaRegistration> {
  return withWriter(teamId, actor, async (tx, memberId) => {
    // Serialised by the membership lock. Replace only this member's unused link.
    await tx.execute(
      'DELETE FROM weacon_orca_connectors WHERE team_id = ? AND owner_member_id = ? AND worker_hash IS NULL',
      [teamId, memberId],
    );
    // Lock by a stable primary key on redemption. Clearing a secondary unique key
    // during concurrent FOR UPDATE lookups can deadlock InnoDB. The digest is
    // never accepted as a bearer credential.
    const secret = token();
    const registration = { id: digest(secret), token: secret, expiresAt: Date.now() + 10 * 60_000 };
    await tx.execute(
      `INSERT INTO weacon_orca_connectors (id, team_id, owner_member_id, expires_at)
       VALUES (?, ?, ?, ?)`,
      [registration.id, teamId, memberId, new Date(registration.expiresAt)],
    );
    return registration;
  });
}

export function removeConnector(teamId: number, actor: string[], id: string) {
  return withWriter(teamId, actor, async (tx, memberId, admin) => {
    const { affectedRows } = await tx.execute(
      'DELETE FROM weacon_orca_connectors WHERE id = ? AND team_id = ? AND (owner_member_id = ? OR ? = 1)',
      [id, teamId, memberId, admin ? 1 : 0],
    );
    if (!affectedRows) throw new OrcaError('连接不存在或无权移除', 404);
  });
}

function label(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || [...value.trim()].length > 128 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new OrcaError('Bot 名称和设备名需为 1–128 个字符', 400);
  }
  return value.trim();
}

export async function registerConnector(registration: string, input: { name?: unknown; device?: unknown }) {
  const name = label(input?.name);
  const device = label(input?.device);
  await ensureOrcaSchema();
  return withWeaconTransaction(async tx => {
    const row = await tx.queryOne<{ id: string; team: string; owner_member_id: number }>(
      `SELECT c.id, c.owner_member_id, t.name AS team
         FROM weacon_orca_connectors c ${activeOwner}
        WHERE c.id = ? AND c.worker_hash IS NULL AND c.expires_at > UTC_TIMESTAMP(3)
        FOR UPDATE`,
      [digest(registration)],
    );
    if (!row) throw new OrcaError('注册链接已失效，请重新添加', 401);
    const existing = await tx.queryOne(
      'SELECT id FROM weacon_orca_connectors WHERE owner_member_id = ? AND device = ? AND bot_name = ?',
      [row.owner_member_id, device, name],
    );
    if (existing) throw new OrcaError('该设备的同名 Bot 已注册，请先在团队页移除旧连接', 409);
    const workerToken = token();
    await tx.execute(
      `UPDATE weacon_orca_connectors
          SET expires_at = NULL, worker_hash = ?,
              bot_name = ?, device = ?, last_seen_at = UTC_TIMESTAMP(3)
        WHERE id = ?`,
      [digest(workerToken), name, device, row.id],
    );
    return { id: row.id, team: row.team, workerToken };
  });
}

export async function heartbeat(workerToken: string) {
  await ensureOrcaSchema();
  const { affectedRows } = await executeWeacon(
    `UPDATE weacon_orca_connectors c ${activeOwner}
        SET c.last_seen_at = UTC_TIMESTAMP(3)
      WHERE c.worker_hash = ?`,
    [digest(workerToken)],
  );
  if (!affectedRows) throw new OrcaError('连接已失效', 401);
}

export async function disconnect(workerToken: string) {
  await ensureOrcaSchema();
  const { affectedRows } = await executeWeacon(
    `DELETE c FROM weacon_orca_connectors c ${activeOwner} WHERE c.worker_hash = ?`,
    [digest(workerToken)],
  );
  if (!affectedRows) throw new OrcaError('连接已失效', 401);
}
