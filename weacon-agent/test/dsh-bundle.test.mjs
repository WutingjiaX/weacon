import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { writeDshBundle, unpackDshBundle } from '../dist/dsh/bundle.js';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bundle-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = { async list() { return [{ header: { id: 'root' } }, { header: { id: 'child', parentSession: 'root' } }]; },
    async open(id) { return { header: { id }, async read() { return { events: [{ seq: 0, type: 'user/message', data: { id: `${id}-user`, source: { kind: 'user' }, content: [{ type: 'text', text: 'historical text' }] } }] }; }, async close() {} }; } };
  return { home, store, output: path.join(home, 'bundle.dsh.jsonl') };
}
test('dsh bundle preserves native root/child events and exact attachment bytes', async t => {
  const { home, store, output } = fixture(t);
  const assets = path.join(home, 'attachments/v1'); fs.mkdirSync(assets, { recursive: true });
  const data = Buffer.alloc(900000, 137);
  fs.writeFileSync(path.join(assets, 'image.png'), data);
  fs.writeFileSync(path.join(home, '.credentials.yaml'), 'do-not-export');
  await writeDshBundle(store, home, 'root', output, () => false);
  assert.doesNotMatch(fs.readFileSync(output, 'utf8'), /do-not-export/);
  const result = await unpackDshBundle(output, path.join(home, 'unpacked'));
  const index = JSON.parse(fs.readFileSync(result.indexPath, 'utf8'));
  assert.equal(index.sessions.length, 2);
  assert.deepEqual(fs.readFileSync(index.attachments[0].path), data);
  assert.match(fs.readFileSync(index.sessions[0].path, 'utf8'), /historical text/);
});
test('dsh bundle rejects attachment symlinks and cancels without publishing partial output', async t => {
  const { home, store, output } = fixture(t);
  fs.symlinkSync(os.tmpdir(), path.join(home, 'attachments'), 'dir');
  await assert.rejects(writeDshBundle(store, home, 'root', output, () => false), /unsafe/);
  assert.equal(fs.existsSync(output), false);
  fs.unlinkSync(path.join(home, 'attachments'));
  await assert.rejects(writeDshBundle(store, home, 'root', output, () => true), /cancelled/);
  assert.equal(fs.existsSync(output), false);
});
test('bundle decoding rejects traversal, truncation, event gaps and corrupted attachments', async t => {
  const { home, store, output } = fixture(t);
  fs.mkdirSync(path.join(home, 'attachments'), { recursive: true }); fs.writeFileSync(path.join(home, 'attachments/image.png'), 'image bytes');
  await writeDshBundle(store, home, 'root', output, () => false);
  const text = fs.readFileSync(output, 'utf8');
  for (const [name, corrupted] of [
    ['traversal', text.replaceAll('attachments/image.png', 'attachments/../../escape')],
    ['truncation', text.slice(0, text.lastIndexOf('{"type":"bundle-end"'))],
    ['gap', text.replace('"seq":0', '"seq":4')],
    ['checksum', text.replace('"dataBase64":"aW1hZ2UgYnl0ZXM="', '"dataBase64":"aW1hZ2UgYnl0ZXQ="')],
  ]) {
    const file = path.join(home, name + '.jsonl'); fs.writeFileSync(file, corrupted);
    await assert.rejects(unpackDshBundle(file, path.join(home, 'bad')));
    assert.deepEqual(fs.readdirSync(path.join(home, 'bad')), []);
  }
});

test('bundle decoding bounds descriptors across hundreds of interleaved sessions and attachments', { skip: process.platform === 'win32' }, t => {
  const { home, output } = fixture(t);
  const count = 300;
  const rows = [{ type: 'dsh-bundle-v1', version: 1, rootSessionId: 'session-0' }];
  for (let i = 0; i < count; i++) {
    rows.push({ type: 'session', sessionId: `session-${i}`, header: { id: `session-${i}` } },
      { type: 'native-event', sessionId: `session-${i}`, event: { type: 'test', seq: 0, data: {} } },
      { type: 'attachment-chunk', path: `attachments/${i}.png`, offset: 0, dataBase64: Buffer.from('a').toString('base64') });
  }
  const sha256 = crypto.createHash('sha256').update('ab').digest('hex');
  for (let i = count - 1; i >= 0; i--) {
    rows.push({ type: 'native-event', sessionId: `session-${i}`, event: { type: 'test', seq: 1, data: {} } },
      { type: 'attachment-chunk', path: `attachments/${i}.png`, offset: 1, dataBase64: Buffer.from('b').toString('base64') },
      { type: 'attachment-end', path: `attachments/${i}.png`, byteSize: 2, sha256 });
  }
  rows.push({ type: 'bundle-end', sessionCount: count, attachmentCount: count });
  fs.writeFileSync(output, rows.map(JSON.stringify).join('\n') + '\n');
  const script = `
    import assert from 'node:assert/strict'; import fs from 'node:fs';
    import { unpackDshBundle } from ${JSON.stringify(new URL('../dist/dsh/bundle.js', import.meta.url).href)};
    const { indexPath } = await unpackDshBundle(process.argv[1], process.argv[2]);
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    assert.equal(index.sessions.length, 300); assert.equal(index.attachments.length, 300);
    for (const asset of index.attachments) assert.equal(fs.readFileSync(asset.path, 'utf8'), 'ab');
    for (const session of index.sessions) assert.deepEqual(fs.readFileSync(session.path, 'utf8').trim().split('\\n').map(line => JSON.parse(line).seq), [0, 1]);
  `;
  // Limit the hard limit too: Node otherwise raises its soft limit at startup.
  const child = spawnSync('/bin/sh', ['-c', 'ulimit -S -n 256; ulimit -H -n 256; exec "$@"', 'dsh-test',
    process.execPath, '--input-type=module', '-e', script, output, path.join(home, 'decoded')], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
