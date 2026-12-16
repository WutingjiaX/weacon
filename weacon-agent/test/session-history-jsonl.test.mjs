import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sessionRows, withSessionHistorySnapshot, HistoryWorkerRequired, STREAM_SESSION_BYTES } from '../dist/actions/session-history-jsonl.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-jsonl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'session.jsonl');
}

function largeFile(file) {
  fs.writeFileSync(file, '{"padding":"');
  const chunk = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 65; i++) fs.appendFileSync(file, chunk);
  fs.appendFileSync(file, '"}\n{"value":"original"}');
}

test('long lines scan each input byte once and preserve split UTF-8 and partial tails', (t) => {
  const file = fixture(t);
  const prefix = '{"value":"';
  fs.writeFileSync(file, prefix + 'x'.repeat(1024 * 1024 - Buffer.byteLength(prefix) - 1));
  fs.appendFileSync(file, '中文🙂'); // first multibyte character crosses the chunk boundary
  for (let i = 0; i < 64; i++) fs.appendFileSync(file, 'x'.repeat(1024 * 1024));
  fs.appendFileSync(file, '"}\n{malformed}\n\n{"last":true}\n{"partial":');
  let scanned = 0;
  const indexOf = Buffer.prototype.indexOf;
  t.mock.method(Buffer.prototype, 'indexOf', function (needle, offset = 0, ...args) {
    if (needle === 10) scanned += this.length - offset;
    return indexOf.call(this, needle, offset, ...args);
  });
  const rows = [...sessionRows(file)()];
  assert.equal(rows.length, 2);
  assert.ok(rows[0].value.includes('中文🙂'));
  assert.deepEqual(rows[1], { last: true });
  assert.ok(scanned < fs.statSync(file).size * 2, 'no repeated scans of an expanding pending line');
});

test('two passes retain the same inode and byte boundary across append and replacement', (t) => {
  const file = fixture(t);
  largeFile(file);
  withSessionHistorySnapshot(() => {
    const rows = sessionRows(file);
    assert.equal([...rows()].at(-1).value, 'original');
    fs.appendFileSync(file, '\n{"value":"appended"}');
    fs.renameSync(file, `${file}.old`);
    fs.writeFileSync(file, '{"value":"replacement"}');
    assert.equal([...rows()].at(-1).value, 'original');
    assert.equal([...sessionRows(file)()].at(-1).value, 'original');
  });
  assert.deepEqual([...sessionRows(file)()], [{ value: 'replacement' }]);
});

test('truncation between streaming passes fails explicitly and closes descriptors', (t) => {
  const file = fixture(t);
  largeFile(file);
  let opened = 0;
  let closed = 0;
  const open = fs.openSync;
  const close = fs.closeSync;
  t.mock.method(fs, 'openSync', (...args) => { opened++; return open(...args); });
  t.mock.method(fs, 'closeSync', (...args) => { closed++; return close(...args); });
  assert.throws(() => withSessionHistorySnapshot(() => {
    const rows = sessionRows(file);
    for (const row of rows()) { assert.ok(row); }
    fs.truncateSync(file, 0);
    [...rows()];
  }), /truncated/);
  assert.equal(opened, closed);
});

test('64 MiB remains on the small path, cumulative children and 64 MiB + 1 offload', (t) => {
  const file = fixture(t);
  fs.writeFileSync(file, '{}');
  fs.truncateSync(file, STREAM_SESSION_BYTES);
  assert.doesNotThrow(() => withSessionHistorySnapshot(() => sessionRows(file), true));
  fs.truncateSync(file, STREAM_SESSION_BYTES + 1);
  assert.throws(() => withSessionHistorySnapshot(() => sessionRows(file), true), HistoryWorkerRequired);
  fs.truncateSync(file, STREAM_SESSION_BYTES);
  fs.writeFileSync(`${file}.child`, '{}');
  assert.throws(() => withSessionHistorySnapshot(() => {
    sessionRows(file);
    sessionRows(`${file}.child`);
  }, true), HistoryWorkerRequired);
});

test('files above the former 200 MiB cap and multi-GiB files are admitted to workers', (t) => {
  const file = fixture(t);
  fs.writeFileSync(file, '{}');
  for (const size of [200 * 1024 * 1024 + 1, 5 * 1024 ** 3]) {
    fs.truncateSync(file, size);
    assert.doesNotThrow(() => withSessionHistorySnapshot(() => sessionRows(file)));
    assert.throws(() => withSessionHistorySnapshot(() => sessionRows(file), true), HistoryWorkerRequired);
  }
});
