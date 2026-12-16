import assert from 'node:assert/strict';
import test from 'node:test';
import { createLarkChannel, DefaultCache } from '@larksuiteoapi/node-sdk';
import { groupInitializationLoader } from './group-initialization-test-loader.mjs';
const { parseGroupCardRevision, parseGroupTemplateSelection, parseGroupDevboxSelection, parseGroupProviderSelection } = groupInitializationLoader()('module/user-bot-gateway/group-initialization-policy.ts');

const { buildUserBotWorktreeCard } = groupInitializationLoader()('module/user-bot-gateway/cards.ts');

const flatten = value => Array.isArray(value) ? value.flatMap(flatten)
  : value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(flatten)] : [];

test('the real SDK delivers revised confirmation, refresh and retry buttons while deduplicating redeliveries', async () => {
  let handlers;
  const channel = createLarkChannel({ appId: 'offline-test', appSecret: 'offline-test', cache: new DefaultCache(),
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} }, includeRawEvent: true,
    safety: { chatQueue: { enabled: true } } });
  // Register the real normalization + safety handlers, without a network connection.
  channel.dispatcher = { register(value) { handlers = value; } };
  channel.registerDispatcherHandlers();
  const received = [];
  channel.on('cardAction', (event) => received.push({ action: event.action.value.action,
    revision: parseGroupCardRevision(event.action.value), template: parseGroupTemplateSelection(event.raw),
    agentId: parseGroupDevboxSelection(event.raw), provider: parseGroupProviderSelection(event.raw) }));
  const rawEvents = [];
  async function click(revision, action, template) {
    const selecting = action !== 'retry_group_worktree';
    const card = buildUserBotWorktreeCard({ state: selecting ? 'processing' : 'error', content: '测试', platformUrl: '',
      actionRevision: String(revision), retryable: true,
      selection: selecting ? { options: [{ id: 11, label: '模板 - 「团队」' }] } : undefined });
    const controls = flatten(card);
    const button = controls.find((item) => item.behaviors?.some((behavior) => behavior.type === 'callback' && behavior.value?.action === action));
    assert.ok(button, `${action} must configure a JSON 2.0 callback behavior`);
    const callback = button.behaviors.find((behavior) => behavior.type === 'callback');
    const event = { context: { open_message_id: 'om_test', open_chat_id: 'oc_test' }, operator: { open_id: 'ou_owner' },
      action: { tag: button.tag, name: button.name, value: callback.value,
        ...(template ? { form_value: { repository_template: String(template), devbox: 'agent-b', ai_agent: 'codex' } } : {}) } };
    rawEvents.push(event);
    await handlers['card.action.trigger'](event);
  }
  try {
    assert.equal(channel.safety.seenCache.ttlMs, 12 * 60 * 60 * 1000);
    await click(1, 'confirm_group_template', 13); // e.g. validation fails for a stale template
    await click(2, 'confirm_group_template', 11); // corrected selection on the updated card
    await click(3, 'refresh_group_templates');
    await click(4, 'refresh_group_templates');
    await click(5, 'retry_group_worktree');
    await click(6, 'retry_group_worktree'); // previous retry failed; the next attempt remains usable
    assert.equal(received.length, 6);
    assert.deepEqual(received.map((item) => item.revision), ['1', '2', '3', '4', '5', '6']);
    assert.deepEqual(received.slice(0, 2).map((item) => item.template), [13, 11]);
    assert.deepEqual(received.slice(0, 2).map((item) => [item.agentId, item.provider]), [['agent-b', 'codex'], ['agent-b', 'codex']]);
    for (const event of rawEvents) await handlers['card.action.trigger'](event);
    assert.equal(received.length, 6, 'same-event redelivery must still be deduplicated');
  } finally { await channel.safety.dispose(); }
});

test('callback revisions reject malformed values instead of accepting arbitrary event identities', () => {
  assert.equal(parseGroupCardRevision({ revision: '1' }), '1');
  for (const value of [undefined, {}, [], { revision: 1 }, { revision: '0' }, { revision: '-1' }, { revision: '01' }]) {
    assert.equal(parseGroupCardRevision(value), null);
  }
});
