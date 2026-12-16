import { callbackPolicyForFixture } from './local-callback-test-modules.mjs';
import assert from 'node:assert/strict';
process.env.WEACON_AGENT_WS_GATEWAY_SECRET = 'test-gateway';
import fs from 'node:fs';
import crypto from 'node:crypto';
import test from 'node:test';
import ts from 'typescript';
import * as contract from '../module/bot/notify-target.ts';
import * as agentUi from '../../weacon-agent/src/notify-ui.ts';

const eventId = '12345678-1234-4234-8234-123456789abc';
const input = () => ({ eventId, createdAt: new Date().toISOString(), targetUsersEmail: ['B@example.com', 'a@example.com,b@example.com'], message: '部署完成' });
function load(file, modules) {
  const code = ts.transpileModule(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const localCallbackPolicy = file === 'app/api/callback/route.ts' ? callbackPolicyForFixture(modules) : null;
  new Function('exports', 'require', code)(exports, (name) => {
    if (name === '@/module/local-chats/callback-policy') return localCallbackPolicy;
    if (name === 'server-only') return {};
    if (!(name in modules)) throw new Error(`unexpected dependency: ${name}`);
    return modules[name];
  });
  return exports;
}
const agentContract = load('../weacon-agent/src/notify-target.ts', { './notify-ui.js': agentUi });
for (const [name, parser] of [['agent', agentContract], ['platform', contract]]) {
  test(`${name}: normalizes multiple emails and rejects unsupported combinations`, () => {
    const parsed = parser.validateTargetNotify(input());
    assert.deepEqual(parsed.targetUsersEmail, ['a@example.com', 'b@example.com']);
    assert.equal(parsed.channel, 'bot');
    assert.equal(parsed.title, 'Weacon notification');
    for (const extra of [{ botId: 'cli_test' }, { botid: 'cli_test' }]) assert.throws(() => parser.validateTargetNotify({ ...input(), ...extra }), /暂时只支持主 Bot/);
    for (const extra of [{ channel: 'all' }, { channel: 'platform' }, { groupId: 'oc_x' }, { interaction: {} }, { chatId: 'chat' }, { senderSsoId: 'other' }]) {
      assert.throws(() => parser.validateTargetNotify({ ...input(), ...extra }));
    }
    for (const emails of [[], [''], ['a@example.com,'], ['not-email'], ['a@example.com\nother@example.com'], Array.from({ length: 51 }, (_, i) => `u${i}@example.com`)]) {
      assert.throws(() => parser.normalizeTargetEmails(emails));
    }
    assert.equal(parser.targetNotifyExpired(new Date(Date.now() - 600001).toISOString()), true);
    assert.equal(parser.targetNotifyStatus(['sent', 'failed']), 'partial_failed');
    assert.equal(parser.targetNotifyStatus(['sent', 'pending']), 'queued');
  });
}
function permissionsHarness() {
  let setting = null;
  let tail = Promise.resolve();
  const users = [{ id: 1, sso_id: 'owner@example.com' }, { id: 2, sso_id: 'other@example.com' }];
  const query = async (sql, args) => {
    if (sql.includes('weacon_platform_settings')) return setting ? [{ ...setting }] : [];
    if (sql.includes('weacon_users')) return users.filter((u) => sql.includes('sso_id = ?') ? u.id === args[0] && u.sso_id === args[1] : args.includes(u.id));
    throw new Error(sql);
  };
  const execute = async (sql, args) => {
    if (sql.includes('INSERT INTO weacon_platform_settings')) setting ??= { setting_value: args[1] };
    else if (sql.includes('UPDATE weacon_platform_settings')) Object.assign(setting, { setting_value: args[0], updated_by_sso_id: args[1] });
    else throw new Error(sql);
    return { affectedRows: 1 };
  };
  const module = load('module/bot/notify-permissions.ts', {
    'node:crypto': crypto, './notify-target': contract, '../rds/schema': { ensureTargetNotifySchema: async () => {} },
    '../rds': { queryWeaconRows: query, queryOneWeaconRow: async (...args) => (await query(...args))[0] ?? null,
      withWeaconTransaction: async (fn) => {
        const prev = tail; let release; tail = new Promise((r) => { release = r; }); await prev;
        const previousSetting = setting && { ...setting };
        try { return await fn({ query, execute }); } catch (error) { setting = previousSetting; throw error; } finally { release(); }
      } },
  });
  return { module, users };
}
test('whitelist defaults closed, supports multi-select, rejects stale saves and revokes immediately', async () => {
  const { module } = permissionsHarness();
  assert.equal(await module.hasMainBotNotifyPermission('owner@example.com'), false);
  const initial = await module.getNotifyPermissions();
  const selected = await module.updateNotifyPermissions([1, 2, 1], initial.version, 'admin');
  assert.deepEqual(selected.userIds, [1, 2]);
  assert.equal(selected.updatedBy, 'admin');
  assert.equal(await module.hasMainBotNotifyPermission('owner@example.com'), true);
  await assert.rejects(module.updateNotifyPermissions([], initial.version, 'admin'), (e) => e.status === 409);
  const cleared = await module.updateNotifyPermissions([], selected.version, 'admin');
  assert.deepEqual(cleared.userIds, []);
  await assert.rejects(module.requireMainBotNotifyPermission('owner@example.com'), (e) => e.status === 403 && e.message.includes('平台管理员'));
});
test('deleted and recreated users do not inherit a previous grant', async () => {
  const { module, users } = permissionsHarness();
  const p = await module.getNotifyPermissions();
  await module.updateNotifyPermissions([1], p.version, 'admin');
  users.splice(0, 1, { id: 3, sso_id: 'owner@example.com' });
  assert.equal(await module.hasMainBotNotifyPermission('owner@example.com'), false);
  assert.deepEqual((await module.getNotifyPermissions()).userIds, []);
});
function serviceHarness() {
  const calls = [];
  const state = { owner: 'sender', authOwner: 'sender', permitted: true, existing: null };
  const service = load('module/bot/target-notify-service.ts', {
    '../agents/registry': { getAgent: async () => ({ agent_id: 'agent', owner_sso_id: state.owner, device_type: 'devbox', hostname: 'host' }) },
    '../devbox/keys': { authenticateBoundAgent: async (key, id) => ({ ok: key === 'secret' && id === 'agent', ownerSsoId: state.authOwner }) },
    '../lark/users': { resolveOpenIdsByEmails: async (emails) => { calls.push(['resolve', emails]); return emails.map((_, i) => `ou_${i}`); } },
    '../lark/notification-card': { buildAgentNotificationCard: (card) => card },
    './notify-permissions': { requireMainBotNotifyPermission: async (owner) => { calls.push(['permission', owner]); if (!state.permitted) throw new contract.TargetNotifyError(403, 'MAIN_BOT_NOTIFY_FORBIDDEN', contract.MAIN_BOT_PERMISSION_ERROR); } },
    './target-notify-store': { existingTargetNotify: async () => state.existing, enqueueTargetNotify: async (...args) => { calls.push(['enqueue', ...args]); return { ok: true, status: 'queued' }; } },
    './notify-target': contract, '../rds/schema': { ensureTargetNotifySchema: async () => {} },
  });
  return { service, calls, state };
}
test('bound credentials determine sender; whitelist rejection happens before contacts or enqueue', async () => {
  const { service, calls, state } = serviceHarness();
  const req = new Request('http://localhost', { headers: { authorization: 'Bearer secret' } });
  const context = await service.authorizeTargetNotify(req, 'agent');
  assert.equal(context.owner, 'sender');
  state.permitted = false;
  await assert.rejects(service.submitTargetNotify(context, input()), (e) => e.status === 403 && e.message.includes('平台管理员'));
  assert.deepEqual(calls, [['permission', 'sender']]);
  state.authOwner = 'another-user';
  await assert.rejects(service.authorizeTargetNotify(req, 'agent'), (e) => e.status === 401);
  await assert.rejects(service.authorizeTargetNotify(new Request('http://localhost'), 'agent'), (e) => e.status === 401);
});
test('allowed sends resolve every recipient and existing requests never re-resolve or re-enqueue', async () => {
  const { service, calls, state } = serviceHarness();
  const context = { owner: 'sender', agent: { agent_id: 'agent', hostname: 'devbox' } };
  assert.equal((await service.submitTargetNotify(context, input())).status, 'queued');
  assert.equal(calls[1][0], 'resolve');
  assert.deepEqual(calls[1][1], ['a@example.com', 'b@example.com']);
  assert.equal(calls[2][0], 'enqueue');
  state.existing = { ok: true, status: 'sent' };
  calls.length = 0;
  assert.equal((await service.submitTargetNotify(context, input())).status, 'sent');
  assert.deepEqual(calls, [['permission', 'sender']]);
});
test('worker isolates partial failure, rechecks permission, and uses per-recipient message UUIDs', async () => {
  const jobs = ['a', 'b', 'revoked'].map((id) => ({ id, agent_id: 'agent', sender_sso_id: id === 'revoked' ? 'revoked' : 'sender', event_id: eventId,
    target_email: `${id}@example.com`, open_id: id, card_json: '{}', attempts: 1, lease_token: `lease-${id}` }));
  const finishes = [], sends = [];
  const worker = load('module/bot/target-notify-runtime.ts', {
    '../lark/client': { LarkApiError: class extends Error {} },
    '../lark/messages': { sendCardMessage: async (openId, _card, uuid) => { sends.push([openId, uuid]); if (openId === 'b') throw new Error('network'); return `message-${openId}`; } },
    '../agents/registry': { getAgent: async () => ({ owner_sso_id: 'sender' }) },
    './notify-permissions': { requireMainBotNotifyPermission: async () => {} }, './notify-target': contract,
    './target-notify-store': { claimTargetNotifyJobs: async () => jobs, cleanTargetNotifyHistory: async () => {},
      recipientKey: (id, email) => crypto.createHash('sha256').update(`${id}:${email}`).digest('hex').slice(0, 40),
      finishTargetNotify: async (...args) => finishes.push(args) },
  });
  await worker.drainTargetNotifications();
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0][1], sends[1][1]);
  assert.equal(finishes.find(([job]) => job.id === 'a')[1], 'sent');
  assert.equal(finishes.find(([job]) => job.id === 'b')[1], 'pending');
  assert.equal(finishes.find(([job]) => job.id === 'revoked')[1], 'failed');
});
test('legacy callback rejects explicit recipients before recording callbacks or sending', async () => {
  const route = load('app/api/callback/route.ts', new Proxy({
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
  }, { has: () => true, get: (obj, name) => obj[name] ?? {} }));
  const response = await route.POST(new Request('http://localhost/api/callback', { method: 'POST', headers: { authorization: 'Bearer test-gateway' }, body: JSON.stringify({ agentId: 'agent',
    type: 'notify', actionType: 'agent-notify', payload: { targetUsersEmail: ['a@example.com'] },
  }) }));
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'AUTHENTICATED_NOTIFY_REQUIRED');
});

test('only super admins may load or update the sender whitelist', async () => {
  let admin = false, writes = 0;
  const route = load('app/api/super-admin/main-bot-notify-permissions/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '@/module/super-admin/http': { requireSuperAdmin: () => { if (!admin) throw new Error('forbidden'); return { ssoId: 'admin' }; },
      superAdminErrorResponse: () => ({ status: 403 }) },
    '@/module/bot/notify-permissions': { getNotifyPermissions: async () => ({ userIds: [], version: 'v1' }),
      updateNotifyPermissions: async (ids, version, actor) => { writes++; assert.equal(actor, 'admin'); return { userIds: ids, version }; } },
    '@/module/bot/notify-target': contract,
  });
  const request = () => new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ userIds: [1, 2], expectedVersion: 'v1' }) });
  assert.equal((await route.GET()).status, 403);
  assert.equal((await route.PUT(request())).status, 403); assert.equal(writes, 0);
  admin = true;
  assert.deepEqual((await route.GET()).body.permissions.userIds, []);
  assert.deepEqual((await route.PUT(request())).body.permissions.userIds, [1, 2]); assert.equal(writes, 1);
});

test('invalid style and non-string levels are terminal validation errors on both wire parsers', () => {
  for (const parser of [contract, agentContract]) {
    for (const extra of [{ ui: { header: { color: '#fff' } } }, { level: ['info'] }]) {
      assert.throws(() => parser.validateTargetNotify({ ...input(), ...extra }), (e) => e.status === 400);
    }
  }
});
