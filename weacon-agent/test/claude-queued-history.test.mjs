import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readClaudeSessionHistory } from '../dist/actions/session-history.js';
import { nativeSteeringIdentity } from '../dist/actions/steering-recovery.js';
import { nativeSteeringMessageIds } from '../../platform/app/lib/composerSubmitIntent.mjs';

const queued = (id, prompt = [{ type: 'text', text: '结束' }]) => ({
  type: 'attachment', uuid: `attachment-${id}`, timestamp: '2026-10-10T06:50:51.767Z',
  attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: id, prompt },
});
const user = (id) => ({ type: 'user', uuid: id, message: { role: 'user', content: [{ type: 'text', text: '结束' }] } });
function history(t, rows) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-queued-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'session.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n'));
  return readClaudeSessionHistory('session', root);
}

test('restores consumed steering prompt in order with its delivery identity', (t) => {
  const result = history(t, [user('initial'), queued('inserted'), {
    type: 'assistant', message: { content: [{ type: 'text', text: '好的，已停止探索。' }] },
  }]);
  assert.deepEqual(result.events.map((event) => event.payload.event.type), ['user', 'user', 'assistant']);
  const event = result.events[1];
  assert.equal(event.payload.event.uuid, 'inserted');
  assert.equal(event.created_at, '2026-10-10T06:50:51.767Z');
  assert.deepEqual(event.payload.event.message.content, [{ type: 'text', text: '结束' }]);
  assert.equal(nativeSteeringIdentity(result, 'claude-code', 'inserted'), 'inserted');
  assert.equal(nativeSteeringIdentity(result, 'claude-code', 'attachment-inserted'), undefined);
  const ids = nativeSteeringMessageIds(result.events.map((event) => ({ stage: event.type, payload: event.payload })));
  assert.ok(ids.has('inserted'));
});

for (const attachmentFirst of [false, true]) {
  test(`deduplicates queued and replayed user records (attachment first: ${attachmentFirst})`, (t) => {
    const pair = [user('same-id'), queued('same-id')];
    const result = history(t, [...(attachmentFirst ? pair.reverse() : pair), queued('same-id'), queued('different-id')]);
    assert.deepEqual(result.events.map((event) => event.payload.event.uuid), ['same-id', 'different-id']);
  });
}

test('ignores internal attachments, sidechains and malformed queued prompts', (t) => {
  const result = history(t, [
    { ...queued('child'), isSidechain: true },
    { type: 'attachment', attachment: { type: 'file', content: 'internal' } },
    { ...queued('command'), attachment: { ...queued('command').attachment, commandMode: 'bash' } },
    queued('malformed', {}), { type: 'attachment', attachment: null },
    queued('string', '结束'),
  ]);
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0].payload.event.message.content, [{ type: 'text', text: '结束' }]);
});
