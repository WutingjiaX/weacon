import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseNotifyFormJson } from '../dist/notify-form.js';

const schema = (action) => ({ version: 2, fields: [{ key: 'value', label: '测试值', type: 'input' }],
  actions: [{ key: 'send', type: 'webhook', label: '发送', ...action }] });

test('CLI accepts a direct webhook with fixed and form-derived query parameters', () => {
  const action = { url: 'https://example.com/webhook', query: { source: 'weacon', value: '{{value.value}}' } };
  const parsed = parseNotifyFormJson(JSON.stringify(schema(action)));
  assert.deepEqual(parsed.actions[0], { key: 'send', type: 'webhook', label: '发送', ...action, includeForm: true });
  assert.equal(parseNotifyFormJson(JSON.stringify(schema({ targetId: 'legacy_hook' }))).actions[0].targetId, 'legacy_hook');
});

test('CLI rejects ambiguous destinations, unsafe URLs, credentials and invalid templates', () => {
  for (const action of [
    {}, { url: 'http://example.com' }, { url: 'https://user:pass@example.com' },
    { url: 'https://example.com/#fragment' }, { url: 'https://{{value.value}}/webhook' },
    { url: 'https://example.com', targetId: 'legacy_hook' },
    { targetId: 'legacy_hook', query: { source: 'weacon' } },
    { url: 'https://example.com', query: { value: '{{missing.value}}' } },
    { url: 'https://example.com', query: { value: '{{value.system}}' } },
    { url: 'https://example.com', query: { value: '{{value.value}' } },
    { url: 'https://example.com', query: { value: 123 } },
    { url: 'https://example.com', query: [] },
    { url: 'https://example.com', headers: { authorization: 'secret' } },
    { url: 'https://example.com', secret: 'secret' },
    { url: 'https://example.com', method: 'GET' },
  ]) assert.throws(() => parseNotifyFormJson(JSON.stringify(schema(action))), JSON.stringify(action));
});

test('Agent and independently released Platform share the same webhook contract', () => {
  assert.equal(readFileSync(new URL('../src/notify-webhook-config.ts', import.meta.url), 'utf8'),
    readFileSync(new URL('../../platform/module/bot/notify-webhook-config.ts', import.meta.url), 'utf8'));
});
