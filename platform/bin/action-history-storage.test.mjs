import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const platformRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const registry = fs.readFileSync(path.join(platformRoot, 'module/agents/registry.ts'), 'utf8');
const callbackRoute = fs.readFileSync(path.join(platformRoot, 'app/api/callback/route.ts'), 'utf8');
const agentNotifier = fs.readFileSync(path.join(platformRoot, 'module/bot/agent-notifier.ts'), 'utf8');

test('ordinary callbacks update the one-row lifecycle index without inserting timeline rows', () => {
  assert.equal(registry.includes('UPDATE weacon_action_dispatches'), true);
  assert.equal(registry.includes('SET status = ?'), true);
  assert.equal(registry.includes('keepStandaloneEvent'), true);
  assert.equal(registry.includes("input.actionType === 'agent-notify'"), true);
  assert.equal(registry.includes('supportsLocalActionHistory(input.version)'), true);
  assert.equal(
    registry.includes('SUBSTRING_INDEX(GROUP_CONCAT(type ORDER BY id)'),
    false,
    'run status must never depend on a truncated GROUP_CONCAT',
  );
});

test('duplicate agent notifications retry the idempotent Lark card delivery', () => {
  assert.match(
    callbackRoute,
    /body\.actionType === 'agent-notify'[\s\S]*?notifyAgentOwnerByBot/,
  );
  assert.doesNotMatch(callbackRoute, /body\.actionType === 'agent-notify' && recorded\.inserted/);
  assert.match(agentNotifier, /agent notification is missing eventId/);
});

test('agent notifications older than ten minutes are acknowledged without late delivery', () => {
  assert.match(registry, /action_type = 'agent-notify'/);
  assert.match(registry, /INTERVAL 10 MINUTE/);
  assert.match(callbackRoute, /isAgentNotificationExpired\(body\.eventId, body\.createdAt\)/);
  assert.match(registry, /reportedTimestamp <= Date\.now\(\) - 10 \* 60 \* 1000/);
  assert.match(callbackRoute, /\? 'expired'/);
});

test('agent notifications can use an owner-bound User Bot for private or group cards', () => {
  assert.match(agentNotifier, /getUserBotNotificationConfig\(agent\.owner_sso_id, botId\)/);
  assert.match(agentNotifier, /receiveId: groupId \|\| bot\.ownerOpenId/);
  assert.match(agentNotifier, /receiveIdType: groupId \? 'chat_id' : 'open_id'/);
  assert.match(agentNotifier, /sendUserBotCardMessage/);
});

test('action timelines are fetched from the DevBox local audit log', () => {
  const history = fs.readFileSync(path.join(platformRoot, 'module/agents/action-history.ts'), 'utf8');
  assert.equal(history.includes("type: 'action-history', payload: { actionId }"), true);
  assert.equal(history.includes('Compatibility fallback for old agents and offline DevBoxes'), true);
  assert.equal(registry.includes("'action-history'"), true);
});
