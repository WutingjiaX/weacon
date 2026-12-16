import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOptions, scrubHistory } from './scrub-session-chunk-history.mjs';

const cutoff = '2026-10-27 12:00:00.000000';
const target = 'test database';
const old = '2026-10-26 00:00:00.000000';
const id = (index) => `action-${String(index).padStart(4, '0')}`;

function fixture() {
  // More than one batch of unrelated rows must not stop the scan early.
  const rows = Array.from({ length: 205 }, (_, index) => ({ action_id: id(index),
    action_type: 'echo', updated_at: old, status: 'done',
    request_payload: { operation: 'export-read', dataBase64: 'keep' },
    response_body: { result: { dataBase64: 'keep' } } }));
  for (const operation of ['download-read', 'export-read', 'upload-chunk']) {
    rows.push({ action_id: id(rows.length), action_type: 'chat-session-transfer', updated_at: old,
      status: 'accepted', error: 'original error', request_payload: { operation, chatId: 'scope', dataBase64: 'private' },
      response_body: { ok: true, dataBase64: 'private', result: { offset: 1, dataBase64: 'private' } } });
  }
  rows.push({ ...structuredClone(rows.at(-1)), action_id: id(rows.length), updated_at: '2026-10-28 00:00:00.000000' });
  rows.push({ ...structuredClone(rows.at(-2)), action_id: id(rows.length), request_payload: { operation: 'upload-complete', dataBase64: 'keep' } });
  const queries = [];
  const updates = [];
  let checkpoint;
  let failUpdate = false;
  let failSave = false;
  const deps = {
    target, wait: async () => {},
    query: async (sql, params) => {
      queries.push({ sql, params });
      assert.match(sql, /FORCE INDEX \(PRIMARY\)/);
      if (sql.includes('DATE_FORMAT')) return [{ action_id: rows.at(-1).action_id, cutoff }];
      assert.match(sql, /ORDER BY action_id ASC LIMIT 200/);
      assert.doesNotMatch(sql, /JSON_|action_type/);
      return rows.filter((row) => row.action_id > params[0] && row.action_id <= params[1])
        .slice(0, 200).map(({ action_id }) => ({ action_id }));
    },
    execute: async (sql, params) => {
      updates.push({ sql, params });
      if (failUpdate) { failUpdate = false; throw new Error('write unavailable'); }
      assert.match(sql, /WHERE action_id IN \(\?(?:,\?)*\) AND updated_at <= \?/);
      assert.match(sql, /updated_at = updated_at/);
      assert.match(sql, /JSON_REMOVE\(response_body, '\$\.result.dataBase64', '\$\.dataBase64'\)/);
      const ids = params.slice(0, -1);
      assert.ok(ids.length <= 200);
      assert.equal(params.at(-1), cutoff);
      let affectedRows = 0;
      for (const row of rows) {
        if (!ids.includes(row.action_id) || row.updated_at > cutoff || row.action_type !== 'chat-session-transfer'
          || !['download-read', 'export-read', 'upload-chunk'].includes(row.request_payload.operation)) continue;
        if (!Object.hasOwn(row.request_payload, 'dataBase64') && !Object.hasOwn(row.response_body, 'dataBase64')
          && !Object.hasOwn(row.response_body.result, 'dataBase64')) continue;
        delete row.request_payload.dataBase64;
        delete row.response_body.dataBase64;
        delete row.response_body.result.dataBase64;
        affectedRows++;
      }
      return { affectedRows };
    },
    save: async (value) => {
      if (failSave) { failSave = false; throw new Error('checkpoint unavailable'); }
      checkpoint = structuredClone(value);
    },
  };
  return { deps, rows, queries, updates, checkpoint: () => structuredClone(checkpoint),
    failUpdate: () => { failUpdate = true; }, failSave: () => { failSave = true; } };
}

test('bounded scans advance past clean batches, resume, and preserve lifecycle and recent/unrelated data', async () => {
  const f = fixture();
  const originals = structuredClone(f.rows);
  const first = await scrubHistory({ ...f.deps, maxBatches: 1 });
  assert.equal(first.scanned, 200);
  assert.equal(first.updated, 0);
  assert.equal(first.done, false);
  const state = await scrubHistory({ ...f.deps, checkpoint: f.checkpoint() });
  assert.equal(state.done, true);
  assert.equal(state.scanned, originals.length);
  assert.equal(state.updated, 3);
  assert.deepEqual(f.rows.slice(0, 205), originals.slice(0, 205));
  for (const row of f.rows.slice(205, 208)) {
    assert.deepEqual(row.request_payload, { operation: originals.find((r) => r.action_id === row.action_id).request_payload.operation, chatId: 'scope' });
    assert.deepEqual(row.response_body, { ok: true, result: { offset: 1 } });
    assert.equal(row.status, 'accepted');
    assert.equal(row.updated_at, old);
    assert.equal(row.error, 'original error');
  }
  assert.deepEqual(f.rows.slice(208), originals.slice(208));
  const work = f.queries.length + f.updates.length;
  await scrubHistory({ ...f.deps, checkpoint: f.checkpoint() });
  assert.equal(f.queries.length + f.updates.length, work);
});

test('failed updates do not advance the durable cursor', async () => {
  const f = fixture();
  await scrubHistory({ ...f.deps, maxBatches: 1 });
  const checkpoint = f.checkpoint();
  f.failUpdate();
  await assert.rejects(scrubHistory({ ...f.deps, checkpoint }), /write unavailable/);
  assert.deepEqual(f.checkpoint(), checkpoint);
  assert.equal((await scrubHistory({ ...f.deps, checkpoint })).updated, 3);
});

test('a successful update followed by checkpoint failure can be safely replayed', async () => {
  const f = fixture();
  await scrubHistory({ ...f.deps, maxBatches: 1 });
  const checkpoint = f.checkpoint();
  f.failSave();
  await assert.rejects(scrubHistory({ ...f.deps, checkpoint }), /checkpoint unavailable/);
  assert.deepEqual(f.checkpoint(), checkpoint);
  const result = await scrubHistory({ ...f.deps, checkpoint });
  assert.equal(result.done, true);
  assert.equal(result.updated, 0); // Already scrubbed; no duplicate updates.
});

test('cutoff and upper bound remain fixed across resume and invalid/cross-database cursors fail closed', async () => {
  const f = fixture();
  await scrubHistory({ ...f.deps, maxBatches: 1 });
  const checkpoint = f.checkpoint();
  f.rows.push({ action_id: 'z-new', request_payload: { dataBase64: 'keep' } });
  const result = await scrubHistory({ ...f.deps, checkpoint });
  assert.equal(result.upper, checkpoint.upper);
  assert.equal(result.cutoff, checkpoint.cutoff);
  assert.equal(result.scanned, 210);
  assert.equal(f.rows.at(-1).request_payload.dataBase64, 'keep');
  assert.equal(f.queries.filter(({ sql }) => sql.includes('DATE_FORMAT')).length, 1);
  await assert.rejects(scrubHistory({ ...f.deps, target: 'other database', checkpoint }), /another database/);
  await assert.rejects(scrubHistory({ ...f.deps, checkpoint: { ...checkpoint, cutoff: 'bad date' } }), /Invalid checkpoint/);
});

test('empty tables finish immediately and CLI accepts only bounded batch budgets', async () => {
  let saved;
  const state = await scrubHistory({ query: async () => [], target,
    save: async (value) => { saved = value; }, execute: () => assert.fail('empty table write') });
  assert.equal(state.done, true);
  assert.deepEqual(saved, state);
  assert.equal(parseOptions(['--help']).help, true);
  assert.equal(parseOptions(['--max-batches', '5']).maxBatches, 5);
  for (const args of [['--max-batches', '0'], ['--max-batches', '1001'], ['--max-batches', '1.5'], ['--checkpoint'], ['--typo']]) {
    assert.throws(() => parseOptions(args));
  }
});
