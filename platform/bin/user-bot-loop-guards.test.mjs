import assert from 'node:assert/strict';
import test from 'node:test';
import { createSelfBotGuard, guardBotReplyCard } from '../module/user-bot-gateway/bot-loop-guards.ts';

test('self guard compares matching ID types and caches target open ID', async () => {
  let requests = 0;
  const guard = createSelfBotGuard({ request: async (request) => {
    assert.equal(request.url, '/open-apis/bot/v3/info');
    requests++;
    return { code: 0, bot: { open_id: 'ou_target' } };
  } }, 'cli_target');
  assert.equal(await guard({ appId: 'cli_target', openBotId: null }, ''), true);
  assert.equal(requests, 0);
  assert.equal(await guard({ appId: null, openBotId: 'ou_target' }, ''), true);
  assert.equal(await guard({ appId: null, openBotId: null }, 'ou_target'), true);
  assert.equal(await guard({ appId: 'cli_other', openBotId: 'ou_other' }, 'ou_other'), false);
  assert.equal(requests, 1);
});

test('identity lookup failure does not admit a sender and is retried', async () => {
  let requests = 0;
  const guard = createSelfBotGuard({ request: async () => {
    if (++requests === 1) throw new Error('unavailable');
    return { code: 0, bot: { open_id: 'ou_target' } };
  } }, 'cli_target');
  await assert.rejects(guard({ appId: null, openBotId: 'ou_target' }, ''), /unavailable/);
  assert.equal(await guard({ appId: null, openBotId: 'ou_target' }, ''), true);
});

test('all card fields remove native source Bot mentions while retaining human mentions', () => {
  const sender = { sender_kind: 'app', sender_app_id: 'cli_source', sender_open_bot_id: 'ou_source' };
  const card = { body: { elements: [
    { content: '<at id=ou_source></at> <at user_id="ou_source">Source</at> <at id=ou_human></at>' },
    { content: "<at id='cli_source'/>" },
  ] }, header: { title: { content: '<at id=ou_source>Source</at>' } } };
  const safe = guardBotReplyCard(card, sender);
  assert.equal(safe.body.elements[0].content, 'Bot Source <at id=ou_human></at>');
  assert.equal(safe.body.elements[1].content, 'Bot');
  assert.equal(safe.header.title.content, 'Source');
  assert.equal(guardBotReplyCard(card, { sender_kind: 'user' }), card);
  assert.match(card.body.elements[0].content, /ou_source/);
});

test('app-only source identity cannot leak an unresolved native Bot mention', () => {
  const card = { content: '<at id=ou_unknown></at>' };
  assert.equal(guardBotReplyCard(card, { sender_kind: 'app', sender_app_id: 'cli_source', sender_open_id: 'cli_source' }).content, 'Bot');
});
