import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules) {
  const source = readFileSync(new URL(`../module/agents/${file}.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return exports;
}

const pending = new Set(['queued', 'delivered', 'accepted', 'running']);
const chunkAction = { type: 'chat-session-transfer', payload: { operation: 'download-read' } };
const agent = { agent_id: 'test-agent', connection_status: 'connected', channel_age_seconds: 0 };
const resultBody = (data = 'chunk data') => ({ ok: true, type: 'chat-session-transfer', result: { dataBase64: Buffer.from(data).toString('base64') } });

// Execute the real transport functions against a SQL boundary double. Rows are
// copied on reads, predicates are enforced on writes, and callbacks can race a
// consumer independently, as they do across separate Platform processes.
function fixture(transport) {
  const table = transport === 'sse' ? 'weacon_reverse_actions' : 'weacon_ws_actions';
  const rows = new Map();
  const dispatches = new Map();
  const writes = [];
  let now = Date.now();
  let queued;
  let afterLookup;
  let peakBytes = 0;
  let failRelease = false;
  const isChunk = (row) => row.action_type === 'file-read'
    || (row.action_type === 'file-list' && row.request_payload?.operation === 'read')
    || row.action_type === 'chat-search'
    || (row.action_type === 'chat-session-transfer' && ['download-read', 'export-read', 'upload-chunk'].includes(row.request_payload?.operation));
  const cleanupPending = (row) => isChunk(row) && (row.response_body !== null || pending.has(row.status)
    || Object.hasOwn(row.request_payload ?? {}, 'dataBase64')
    || (row.action_type === 'chat-search' && row.request_payload !== null));
  const bytes = () => [...rows.values()].reduce((sum, row) => sum + (row.response_body?.length ?? 0), 0);
  const tracked = () => { peakBytes = Math.max(peakBytes, bytes()); };
  const scope = (row, values) => row.agent_id === values[0] && row.action_id === values[1] && row.delivery_seq === values[2];

  const execute = async (raw, params) => {
    const sql = raw.replace(/\s+/g, ' ').trim();
    writes.push({ sql, params });
    if (sql.startsWith('INSERT IGNORE')) {
      const row = {
        action_id: params[0], agent_id: params[1], action_type: params[2],
        request_payload: JSON.parse(params[3]), status: 'accepted', delivery_seq: rows.size + 1,
        expires_at: now + params[4] * 1000, response_body: null, response_status: null,
      };
      rows.set(row.action_id, row);
      await queued?.(row);
      return { affectedRows: 1 };
    }
    if (sql.startsWith('UPDATE weacon_ws_connections') || sql.startsWith('UPDATE weacon_agents')) return { affectedRows: 1 };
    if (sql.startsWith('UPDATE weacon_action_dispatches')) {
      if (!sql.includes('JSON_REMOVE')) return { affectedRows: 0 };
      assert.match(sql, /updated_at <= CURRENT_TIMESTAMP - INTERVAL 1 DAY/);
      assert.match(sql, /action_type = 'chat-session-transfer'/);
      let count = 0;
      for (const row of dispatches.values()) {
        if (row.action_type !== 'chat-session-transfer' || !isChunk(row) || row.updated_at > now - 86_400_000) continue;
        delete row.request_payload?.dataBase64;
        if (row.response_body?.result) delete row.response_body.result.dataBase64;
        if (row.response_body) delete row.response_body.dataBase64;
        count++;
      }
      return { affectedRows: count };
    }
    assert.ok(sql.startsWith(`UPDATE ${table}`), sql);
    const transient = sql.includes("'$.operation'");
    let selected = [...rows.values()];
    if (sql.includes('WHERE agent_id = ?')) {
      selected = selected.filter((row) => scope(row, sql.includes('response_body = ?') ? params.slice(4) : params));
    } else if (sql.includes('WHERE action_id = ?')) selected = selected.filter((row) => row.action_id === params[0]);
    if (transient) selected = selected.filter(isChunk);
    if (sql.includes('AND expires_at > CURRENT_TIMESTAMP')) selected = selected.filter((row) => row.expires_at > now);
    if (sql.includes('expires_at <= CURRENT_TIMESTAMP')) selected = selected.filter((row) => row.expires_at <= now);
    if (sql.includes('AND status IN')) {
      const allowed = sql.includes("AND status IN ('queued','delivered')") ? new Set(['queued', 'delivered']) : pending;
      selected = selected.filter((row) => allowed.has(row.status));
    }
    if (sql.includes('WHERE delivery_seq IN')) {
      assert.match(sql, /FORCE INDEX \(PRIMARY\)/);
      assert.match(sql, /AND cleanup_pending = 1 AND expires_at <= CURRENT_TIMESTAMP/);
      selected = selected.filter((row) => params.includes(String(row.delivery_seq)) && cleanupPending(row));
    }
    if (sql.includes('SET response_body = NULL')) {
      if (failRelease && sql.includes('WHERE action_id = ?')) { failRelease = false; throw new Error('temporary DB outage'); }
      for (const row of selected) {
        row.response_body = null;
        if (row.action_type === 'chat-search') row.request_payload = null;
        else if (row.request_payload) delete row.request_payload.dataBase64;
        if (pending.has(row.status)) row.status = 'expired';
      }
    } else if (sql.includes('response_body = ?')) {
      for (const row of selected) {
        row.status = params[0]; row.response_status = params[1]; row.response_body = params[2]; row.error = params[3];
      }
    } else if (sql.includes("status = 'expired'")) {
      for (const row of selected) row.status = 'expired';
    } else if (sql.includes('accepted_at') || sql.includes('started_at')) {
      for (const row of selected) row.status = transport === 'ws' ? params[0] : 'accepted';
    } else assert.fail(`unsupported SQL: ${sql}`);
    tracked();
    return { affectedRows: selected.length };
  };

  const queryOne = async (raw, params) => {
    const sql = raw.replace(/\s+/g, ' ').trim();
    if (sql.includes('FROM weacon_ws_connections')) return { connection_id: 'connection' };
    assert.ok(sql.includes(`FROM ${table}`), sql);
    let row;
    if (sql.includes('WHERE agent_id = ?')) row = [...rows.values()].find((row) => scope(row, params));
    else row = rows.get(params[0]);
    if (!row || (sql.includes("'$.operation'") && !isChunk(row))) return null;
    const value = { ...structuredClone(row), unexpired: row.expires_at > now ? 1 : 0 };
    if (sql.includes('AS unexpired')) await afterLookup?.();
    return value;
  };

  const rds = {
    executeWeacon: execute,
    queryOneWeaconRow: queryOne,
    queryWeaconRows: async () => [],
    withWeaconTransaction: async (fn) => fn({
      execute,
      query: async (sql) => {
        assert.ok(sql.includes(`FROM ${table} FORCE INDEX (idx_`));
        assert.match(sql, /WHERE cleanup_pending = 1 AND expires_at <= CURRENT_TIMESTAMP/);
        assert.match(sql, /LIMIT 200 FOR UPDATE SKIP LOCKED/);
        return [...rows.values()].filter((row) => cleanupPending(row) && row.expires_at <= now)
          .sort((left, right) => left.expires_at - right.expires_at || left.delivery_seq - right.delivery_seq)
          .slice(0, 200).map((row) => ({ delivery_seq: String(row.delivery_seq) }));
      },
    }),
  };
  const retention = load('session-chunk-retention', { 'server-only': {}, '../rds': rds });
  const channel = load(transport === 'sse' ? 'reverse-channel' : 'ws-channel', {
    'server-only': {}, '../rds': rds, '../rds/schema': { ensureAgentWsSchema: async () => {} },
    './session-chunk-retention': retention,
  });
  const record = (row, body = resultBody(), status = body.ok === false ? 400 : 200) => (transport === 'sse' ? channel.recordReverseEvent : channel.recordWsActionEvent)({
    agentId: row.agent_id, actionId: row.action_id, deliverySeq: row.delivery_seq,
    connectionId: 'connection', type: 'result', status, body,
  });
  const dispatch = (id, action = chunkAction, timeoutMs = 1000) => transport === 'sse'
    ? channel.dispatchReverseAction(agent, action, { actionId: id, persist: false, timeoutMs })
    : channel.dispatchWsAction(agent.agent_id, action, { actionId: id, persist: false, timeoutMs });
  return {
    rows, dispatches, writes, retention: retention.sessionChunkRetention, record, dispatch, bytes,
    peakBytes: () => peakBytes,
    onQueued: (fn) => { queued = fn; }, afterLookup: (fn) => { afterLookup = fn; },
    expire: () => { now += 100_000; }, failRelease: () => { failRelease = true; },
  };
}

for (const transport of ['sse', 'ws']) {
  for (const action of [
    { type: 'file-read', payload: { path: '/tmp/private.bin', encoding: 'base64', offset: 0, length: 1024 * 1024 } },
    { type: 'file-read', payload: { path: '/tmp/private.txt' } },
    { type: 'file-list', payload: { operation: 'read', rootId: 'weacon-home', path: 'private.png', encoding: 'base64' } },
  ]) {
    const label = `${action.type}/${action.payload.encoding ?? 'text'}`;
    const body = { ok: true, type: action.type, result: action.payload.encoding
      ? { dataBase64: Buffer.from('private file bytes').toString('base64') } : { content: 'private file text' } };
    test(`${transport}: ${label} results are consumed once and never copied into lifecycle rows`, async () => {
      const f = fixture(transport);
      f.onQueued((row) => f.record(row, body));
      const result = await f.dispatch('file', action);
      assert.deepEqual(result.body, body);
      assert.equal(f.bytes(), 0);
      const row = f.rows.get('file');
      assert.equal(row.request_payload.path, action.payload.path);
      if (action.type === 'file-list') assert.equal(row.request_payload.operation, 'read');
      assert.equal(await f.record(row, body), true);
      assert.equal(f.bytes(), 0, 'a late result cannot repopulate consumed bytes');
      assert.equal(f.writes.filter(({ sql }) => sql.startsWith('UPDATE weacon_action_dispatches')).length, 0);
    });
    test(`${transport}: ${label} cleanup survives timeout, crashes and a temporary DB failure`, async () => {
      const timedOut = fixture(transport);
      assert.equal((await timedOut.dispatch('timeout', action, 0)).status, 504);
      const timeoutRow = timedOut.rows.get('timeout');
      assert.equal(timeoutRow.status, 'expired');
      await timedOut.record(timeoutRow, body);
      assert.equal(timedOut.bytes(), 0);

      const f = fixture(transport);
      f.onQueued((row) => f.record(row, body));
      f.failRelease();
      assert.equal((await f.dispatch('orphan', action)).ok, true);
      assert.ok(f.bytes() > 0);
      f.expire(); await f.retention.sweep(transport);
      assert.equal(f.bytes(), 0);
      await f.record(f.rows.get('orphan'), body);
      assert.equal(f.bytes(), 0);
    });
  }

  test(`${transport}: file metadata listing keeps its existing response semantics`, async () => {
    const f = fixture(transport);
    const body = { ok: true, result: { entries: [{ name: 'entry' }] } };
    f.onQueued((row) => f.record(row, body));
    await f.dispatch('listing', { type: 'file-list', payload: { operation: 'list' } });
    assert.ok(f.bytes() > 0);
    f.expire(); await f.retention.sweep(transport);
    assert.ok(f.bytes() > 0);
  });

  test(`${transport}: large file downloads clear every block while leaving only delivery receipts`, async () => {
    const f = fixture(transport);
    const body = { ok: true, type: 'file-read', result: { dataBase64: 'x'.repeat(1024 * 1024) } };
    f.onQueued((row) => f.record(row, body));
    for (let index = 0; index < 96; index++) {
      const result = await f.dispatch(`file-${index}`, { type: 'file-read',
        payload: { path: '/tmp/large.bin', encoding: 'base64', offset: index * 768 * 1024, length: 768 * 1024 } });
      assert.equal(result.ok, true);
      assert.equal(f.bytes(), 0);
    }
    assert.ok(f.peakBytes() <= Buffer.byteLength(JSON.stringify(body)));
  });

  test(`${transport}: the real export/upload pipeline consumes readable chunks and erases uploaded request bytes`, async () => {
    const f = fixture(transport);
    const data = Buffer.from('private session event\n'.repeat(90_000));
    const hash = 'a'.repeat(64);
    let offset = 0;
    let actionIndex = 0;
    f.onQueued(async (row) => {
      const payload = row.request_payload;
      let result;
      switch (payload.operation) {
        case 'export-init': result = { byteSize: data.length, sha256: hash, provider: 'codex' }; break;
        case 'upload-init': result = { nextOffset: 0 }; break;
        case 'export-read': result = { dataBase64: data.subarray(payload.offset, payload.offset + payload.length).toString('base64') }; break;
        case 'upload-chunk': {
          const received = Buffer.from(payload.dataBase64, 'base64');
          assert.deepEqual(received, data.subarray(offset, offset + received.length));
          offset += received.length;
          result = { nextOffset: offset };
          break;
        }
        case 'upload-complete': result = { status: 'ready' }; break;
        default: assert.fail(`Unexpected operation ${payload.operation}`);
      }
      await f.record(row, { ok: true, result });
    });
    const service = load('../tasks/chat-session-transfer', { 'server-only': {}, '../agents/registry': {
      dispatchAction: (_agentId, action) => f.dispatch(`pipeline-${actionIndex++}`, action),
    } });
    const downloaded = await service.downloadChatSession({ sourceAgentId: 'source', targetAgentId: 'target',
      chatId: 'chat', taskId: 'task', sessionId: 'session', provider: 'codex' });
    assert.equal(downloaded.byteSize, data.length);
    assert.equal(offset, data.length);
    const chunks = [...f.rows.values()].filter((row) => ['export-read', 'upload-chunk'].includes(row.request_payload?.operation));
    assert.ok(chunks.length >= 6);
    for (const row of chunks) {
      assert.equal(row.response_body, null);
      assert.equal(Object.hasOwn(row.request_payload, 'dataBase64'), false);
      assert.equal(row.status, 'completed');
      assert.equal(await f.record(row, resultBody('late private data')), true);
      assert.equal(row.response_body, null);
    }
    assert.equal(f.writes.some(({ sql, params }) => sql.startsWith('UPDATE weacon_action_dispatches') && JSON.stringify(params).includes('dataBase64')), false);
  });

  for (const operation of ['export-read', 'upload-chunk']) {
    const action = { type: 'chat-session-transfer', payload: { operation, chatId: 'transfer', offset: 0,
      ...(operation === 'upload-chunk' ? { dataBase64: Buffer.from('private bytes').toString('base64') } : { length: 100 }) } };
    test(`${transport}: ${operation} retains unexpired delivery bytes and recovers an immediate cleanup outage`, async () => {
      const f = fixture(transport);
      f.onQueued(async (row) => {
        await f.retention.sweep(transport);
        assert.equal(row.status, 'accepted');
        if (operation === 'upload-chunk') assert.equal(row.request_payload.dataBase64, action.payload.dataBase64);
        await f.record(row, operation === 'upload-chunk' ? { ok: true, result: { nextOffset: 13 } } : resultBody('private bytes'));
      });
      f.failRelease();
      const result = await f.dispatch('cleanup-outage', action);
      assert.equal(result.ok, true);
      assert.equal(operation === 'upload-chunk' ? result.body.result.nextOffset : Buffer.from(result.body.result.dataBase64, 'base64').toString(),
        operation === 'upload-chunk' ? 13 : 'private bytes');
      const row = f.rows.get('cleanup-outage');
      assert.notEqual(row.response_body, null);
      if (operation === 'upload-chunk') assert.equal(row.request_payload.dataBase64, action.payload.dataBase64);
      f.expire();
      await f.retention.sweep(transport);
      assert.equal(row.response_body, null);
      assert.equal(Object.hasOwn(row.request_payload, 'dataBase64'), false);
    });

    test(`${transport}: ${operation} clears 500 responses, times out pending work, and ACKs late callbacks without refill`, async () => {
      const failed = fixture(transport);
      failed.onQueued((row) => failed.record(row, { ok: false, error: 'failed snapshot' }, 500));
      const error = await failed.dispatch('failed-transfer', action);
      assert.equal(error.status, 500);
      assert.equal(error.body.error, 'failed snapshot');
      const failedRow = failed.rows.get('failed-transfer');
      assert.equal(failedRow.response_body, null);
      assert.equal(Object.hasOwn(failedRow.request_payload, 'dataBase64'), false);
      assert.equal(await failed.record(failedRow), true);
      assert.equal(failedRow.response_body, null);

      const timedOut = fixture(transport);
      const timeout = await timedOut.dispatch('timeout-transfer', action, 0);
      assert.equal(timeout.ok, false);
      assert.equal(timeout.status, 504);
      const row = timedOut.rows.get('timeout-transfer');
      assert.equal(row.status, 'expired');
      assert.equal(Object.hasOwn(row.request_payload, 'dataBase64'), false);
      assert.equal(await timedOut.record(row), true);
      assert.equal(row.response_body, null);
    });

    test(`${transport}: ${operation} cleanup fences an in-flight callback and sweeps old terminal requests`, async () => {
      const f = fixture(transport);
      await f.dispatch('race-transfer', action, 0);
      const row = f.rows.get('race-transfer');
      row.status = 'accepted';
      let resume;
      let observed;
      const lookup = new Promise((resolve) => { observed = resolve; });
      f.afterLookup(() => { observed(); return new Promise((resolve) => { resume = resolve; }); });
      const callback = f.record(row);
      await lookup;
      await f.retention.release(transport, row.action_id);
      resume();
      assert.equal(await callback, true);
      assert.equal(row.status, 'expired');
      assert.equal(row.response_body, null);
      f.afterLookup(undefined);
      row.status = 'failed';
      row.request_payload = structuredClone(action.payload);
      row.response_body = operation === 'export-read' ? JSON.stringify(resultBody('old bytes')) : null;
      f.expire();
      await f.retention.sweep(transport);
      assert.equal(row.response_body, null);
      assert.equal(Object.hasOwn(row.request_payload, 'dataBase64'), false);
      assert.equal(row.request_payload.operation, operation);
      assert.equal(await f.record(row), true);
      assert.equal(row.response_body, null);
    });
  }

  test(`${transport}: search snippets and query are consumed once, and late results cannot repopulate them`, async () => {
    const f = fixture(transport);
    const action = { type: 'chat-search', payload: { query: 'private search', sessions: [] } };
    const body = { ok: true, type: 'chat-search', result: { searchVersion: 1, matches: [{ snippet: 'private history' }] } };
    f.onQueued((row) => f.record(row, body));
    const result = await f.dispatch('search-result', action);
    assert.equal(result.body.result.matches[0].snippet, 'private history');
    const row = f.rows.get('search-result');
    assert.equal(row.response_body, null);
    assert.equal(row.request_payload, null);
    assert.equal(await f.record(row, body), true);
    assert.equal(row.response_body, null);
    assert.equal(f.writes.filter(({ sql }) => sql.startsWith('UPDATE weacon_action_dispatches')).length, 0);
  });

  test(`${transport}: search timeout expires accepted work and orphan sweep clears the query`, async () => {
    const f = fixture(transport);
    const action = { type: 'chat-search', payload: { query: 'private search', sessions: [] } };
    const result = await f.dispatch('search-timeout', action, 0);
    assert.equal(result.ok, false);
    assert.equal(result.status, 504);
    const row = f.rows.get('search-timeout');
    assert.equal(row.status, 'expired');
    assert.equal(row.request_payload, null);
    row.request_payload = action.payload; // Consumer crashed before cleanup in another process.
    row.status = 'accepted';
    f.expire();
    await f.retention.sweep(transport);
    assert.equal(row.request_payload, null);
    assert.equal(row.status, 'expired');
    row.request_payload = action.payload;
    row.status = 'failed';
    row.response_body = null;
    await f.retention.sweep(transport);
    assert.equal(row.request_payload, null, 'an orphaned terminal error without a response must not retain the search query');
  });

  test(`${transport}: large downloads retain at most one block and clear every consumed response`, async () => {
    const f = fixture(transport);
    const data = 'x'.repeat(768 * 1024);
    const response = resultBody(data);
    f.onQueued((row) => f.record(row, response));
    for (let index = 0; index < 96; index++) {
      const result = await f.dispatch(`chunk-${index}`);
      assert.equal(result.ok, true);
      assert.equal(Buffer.from(result.body.result.dataBase64, 'base64').length, data.length);
      assert.equal(f.bytes(), 0, 'the consumed chunk must not remain in the queue');
    }
    assert.ok(96 * data.length > 64 * 1024 * 1024);
    assert.ok(f.peakBytes() <= Buffer.byteLength(JSON.stringify(response)));
    assert.equal(f.writes.filter(({ sql }) => sql.startsWith('UPDATE weacon_action_dispatches')).length, 0);
    const row = f.rows.get('chunk-0');
    assert.equal(await f.record(row, response), true, 'duplicate delivery must still be ACKed');
    assert.equal(f.bytes(), 0, 'duplicate callback must not refill the cleared body');
  });

  test(`${transport}: timeout is a retryable failure, and late results cannot refill RDS`, async () => {
    const f = fixture(transport);
    const result = await f.dispatch('timed-out', chunkAction, 0);
    assert.equal(result.ok, false);
    assert.equal(result.status, 504);
    const row = f.rows.get('timed-out');
    assert.equal(row.status, 'expired');
    assert.equal(await f.record(row), true);
    assert.equal(f.bytes(), 0);
    assert.equal(row.status, 'expired');
  });

  test(`${transport}: compare-and-set blocks a callback racing timeout cleanup`, async () => {
    const f = fixture(transport);
    await f.dispatch('race', chunkAction, 0);
    const row = f.rows.get('race');
    row.status = 'accepted';
    let resume;
    let observed;
    const lookup = new Promise((resolve) => { observed = resolve; });
    f.afterLookup(() => { observed(); return new Promise((resolve) => { resume = resolve; }); });
    const callback = f.record(row);
    await lookup;
    await f.retention.release(transport, row.action_id);
    resume();
    assert.equal(await callback, true);
    assert.equal(row.status, 'expired');
    assert.equal(f.bytes(), 0);
  });

  test(`${transport}: expiry sweeps orphaned results after consumer crashes without touching normal actions`, async () => {
    const f = fixture(transport);
    await f.dispatch('orphan', chunkAction, 0);
    const orphan = f.rows.get('orphan');
    orphan.status = 'accepted';
    await f.record(orphan);
    f.onQueued((row) => f.record(row, { ok: true, type: 'echo', result: { keep: 'ordinary response' } }));
    const normal = await f.dispatch('ordinary', { type: 'echo', payload: {} });
    assert.equal(normal.body.result.keep, 'ordinary response');
    f.expire();
    await f.retention.sweep(transport);
    assert.equal(orphan.response_body, null);
    assert.notEqual(f.rows.get('ordinary').response_body, null);
    assert.equal(await f.record(orphan), true, 'late retries after expiry are ACKed without a body');
    assert.equal(orphan.response_body, null);
  });

  test(`${transport}: immediate cleanup failures preserve delivery and are recovered by expiry`, async () => {
    const f = fixture(transport);
    f.onQueued((row) => f.record(row));
    f.failRelease();
    const result = await f.dispatch('retry-cleanup');
    assert.equal(result.ok, true);
    assert.ok(f.bytes() > 0);
    f.expire();
    await f.retention.sweep(transport);
    assert.equal(f.bytes(), 0);
  });

  test(`${transport}: failed chunk results are also cleared, while ordinary pending behavior remains compatible`, async () => {
    const f = fixture(transport);
    f.onQueued(async (row) => {
      await f.record(row, { ok: false, type: 'chat-session-transfer', error: 'export snapshot expired' });
    });
    const result = await f.dispatch('failed');
    assert.equal(result.ok, false);
    assert.equal(result.body.error, 'export snapshot expired');
    assert.equal(f.bytes(), 0);
    const pending = fixture(transport);
    const ordinary = await pending.dispatch('normal-timeout', { type: 'echo', payload: {} }, 0);
    assert.equal(ordinary.status, 504);
  });
}

test('periodic expiry cleanup never scans or updates historical lifecycle rows', async () => {
  const f = fixture('sse');
  const old = Date.now() - 2 * 86_400_000;
  for (const operation of ['download-read', 'export-read', 'upload-chunk']) {
    f.dispatches.set(operation, { action_type: 'chat-session-transfer', updated_at: old, status: 'accepted',
      request_payload: { operation, chatId: 'transfer', dataBase64: 'old request bytes' },
      response_body: { ok: true, result: { offset: 0, dataBase64: 'old response bytes' } } });
  }
  const ordinary = { action_type: 'echo', updated_at: old, request_payload: { operation: 'export-read', dataBase64: 'keep' },
    response_body: { result: { dataBase64: 'keep' } } };
  const recent = { action_type: 'chat-session-transfer', updated_at: Date.now(),
    request_payload: { operation: 'upload-chunk', dataBase64: 'pending' }, response_body: null };
  f.dispatches.set('ordinary', ordinary);
  f.dispatches.set('recent', recent);
  f.rows.set('expired', {
    action_id: 'expired', action_type: 'file-read', delivery_seq: 1, status: 'running',
    request_payload: { path: '/private' }, response_body: 'expired response', expires_at: old,
  });
  await f.retention.sweep('sse');
  assert.equal(f.writes.length, 1);
  assert.match(f.writes[0].sql, /^UPDATE weacon_reverse_actions/);
  for (const operation of ['download-read', 'export-read', 'upload-chunk']) {
    const row = f.dispatches.get(operation);
    assert.equal(row.request_payload.dataBase64, 'old request bytes');
    assert.equal(row.response_body.result.dataBase64, 'old response bytes');
    assert.equal(row.status, 'accepted');
  }
  assert.equal(ordinary.request_payload.dataBase64, 'keep');
  assert.equal(ordinary.response_body.result.dataBase64, 'keep');
  assert.equal(recent.request_payload.dataBase64, 'pending');
});

test('cleanup runtime recovers on startup, stays singleton, and leaves disabled WS tables untouched', async () => {
  const source = readFileSync(new URL('../module/agents/session-chunk-runtime.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const calls = [];
  const timers = [];
  const environment = { env: {} };
  const modules = {
    './session-chunk-retention': { sessionChunkRetention: { sweep: async (transport) => { calls.push(transport); } } },
    '../rds/schema': {
      ensureActionQuerySchema: async () => { calls.push('cleanup-schema'); },
      ensureAgentWsSchema: async () => { calls.push('ws-schema'); },
    },
  };
  new Function('exports', 'require', 'process', 'globalThis', 'setInterval', code)(
    exports, (name) => modules[name], environment, {},
    (callback, interval) => { timers.push({ callback, interval }); return { unref() {} }; },
  );
  exports.startSessionChunkCleanupRuntime();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['cleanup-schema', 'sse']);
  assert.equal(timers[0].interval, 60_000);
  exports.startSessionChunkCleanupRuntime();
  assert.equal(timers.length, 1);
  environment.env.WEACON_AGENT_WS_ENABLED = '1'; // sandbox only; no process env changes
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['cleanup-schema', 'sse', 'cleanup-schema', 'sse', 'ws-schema', 'ws']);
});
