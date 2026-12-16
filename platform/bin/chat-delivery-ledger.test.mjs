import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
function fixture() {
  let rows = [], queue = [{ id: 1, message_id: 'queue-a', owner_sso_id: 'owner', chat_id: 'chat', status: 'queued' }];
  let serial = Promise.resolve();
  const queryOne = async (sql, values) => {
    const source = sql.includes('FROM weacon_chat_message_queue') ? queue : rows;
    const row = sql.includes('owner_sso_id = ?')
      ? source.find((r) => r.owner_sso_id === values[0] && r.chat_id === values[1] && r.message_id === values[2])
      : source.find((r) => r.chat_id === values[0] && r.message_id === values[1]);
    return row ? { ...row } : null;
  };
  const execute = async (sql, values) => {
    assert.equal((sql.match(/\?/g) ?? []).length, values.length);
    if (sql.startsWith('INSERT')) {
      const [owner_sso_id, chat_id, task_id, message_id, run_id, payload_hash, source_queue_id, resource_ids_json, attempt_id] = values;
      if (!rows.some((r) => r.chat_id === chat_id && r.message_id === message_id)) {
        rows.push({ id: rows.length + 1, owner_sso_id, chat_id, task_id, message_id, run_id, payload_hash, source_queue_id,
          resource_ids_json, attempt_id, status: 'pending', last_error: null });
      }
    } else if (sql.includes('UPDATE weacon_chat_message_deliveries')) {
      const row = rows.find((r) => r.id === values[2]);
      Object.assign(row, { status: values[0], last_error: values[1] });
    } else if (sql.includes("SET status = 'steering'")) {
      const row = queue.find((r) => r.id === values[1] && r.status === 'queued');
      if (row) Object.assign(row, { status: 'steering', steeringMessageId: values[0] });
    } else if (sql.includes('UPDATE weacon_chat_message_queue')) {
      const row = queue.find((r) => r.owner_sso_id === values[2] && r.chat_id === values[3] && r.message_id === values[4] && r.status === 'steering'
        && (r.steeringMessageId === values[5] || (r.steeringMessageId == null && r.message_id === values[6])));
      if (row) Object.assign(row, { status: values[0], last_error: values[1], lease_expires_at: null, steeringMessageId: undefined });
    } else throw new Error(`Unexpected SQL ${sql}`);
    // Deliberately emulate a driver reporting affectedRows=1 for duplicate no-op.
    return { affectedRows: 1, insertId: 0 };
  };
  const rds = {
    queryOneWeaconRow: queryOne,
    queryWeaconRows: async () => rows.filter((r) => ['pending', 'unknown'].includes(r.status)),
    withWeaconTransaction(fn) {
      const run = serial.then(async () => {
        const backup = structuredClone({ rows, queue });
        try { return await fn({ queryOne, execute }); }
        catch (error) { rows = backup.rows; queue = backup.queue; throw error; }
      });
      serial = run.catch(() => {});
      return run;
    },
  };
  const modules = { 'server-only': {}, 'node:crypto': { randomUUID }, '../rds': rds,
    '../rds/schema': { ensureChatDeliverySchema: async () => {} } };
  const exports = {};
  const code = ts.transpileModule(read('module/tasks/chat-delivery-ledger.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => {
    assert.ok(Object.hasOwn(modules, name), `unexpected import ${name}`);
    return modules[name];
  });
  return { ledger: exports, queue: () => queue };
}
const input = { ownerSsoId: 'owner', chatId: 'chat', taskId: 'task', messageId: 'message', runId: 'run',
  payloadHash: 'hash', sourceQueueId: 'queue-a', resourceIds: ['resource'] };

test('concurrent reservations grant dispatch to exactly one creator independent of affectedRows', async () => {
  const { ledger } = fixture();
  const rows = await Promise.all(Array.from({ length: 20 }, () => ledger.reserveChatDelivery(input)));
  assert.equal(rows.filter((r) => r.created).length, 1);
  assert.equal(new Set(rows.map((r) => r.attempt_id)).size, 1);
  assert.deepEqual(ledger.chatDeliveryResourceIds(rows[0]), ['resource']);
  for (const change of [{ payloadHash: 'different' }, { runId: 'new-run' }, { ownerSsoId: 'other' }, { sourceQueueId: 'other' }, { resourceIds: [] }]) {
    await assert.rejects(ledger.reserveChatDelivery({ ...input, ...change }), /消息 ID/);
  }
  assert.equal(await ledger.getChatDelivery('other', 'chat', 'message'), null);
});

test('accepted receipt and queue settle atomically and stale status cannot reverse acceptance', async () => {
  const { ledger, queue } = fixture();
  await ledger.reserveChatDelivery(input);
  await ledger.settleChatDelivery({ ...input, status: 'unknown', error: 'timeout' });
  assert.equal(queue()[0].status, 'steering');
  assert.equal((await ledger.listUnsettledChatDeliveries()).length, 1);
  await assert.rejects(ledger.settleChatDelivery({ ...input, runId: 'different', status: 'accepted' }), /运行/);
  await ledger.settleChatDelivery({ ...input, status: 'accepted' });
  assert.equal(queue()[0].status, 'cancelled');
  for (const status of ['pending', 'unknown', 'rejected']) {
    const row = await ledger.settleChatDelivery({ ...input, status, error: 'late' });
    assert.equal(row.status, 'accepted');
    assert.equal(row.last_error, null);
  }
  assert.equal((await ledger.listUnsettledChatDeliveries()).length, 0);
  assert.equal((await ledger.reserveChatDelivery(input)).created, false);
});

test('definite rejection returns only steering queue item and cannot be reopened by stale pending', async () => {
  const { ledger, queue } = fixture();
  await ledger.reserveChatDelivery(input);
  await ledger.settleChatDelivery({ ...input, status: 'rejected', error: 'turn ended' });
  assert.equal(queue()[0].status, 'queued');
  assert.equal(queue()[0].last_error, 'turn ended');
  const row = await ledger.settleChatDelivery({ ...input, status: 'pending' });
  assert.equal(row.status, 'rejected');
  assert.equal(row.last_error, 'turn ended');
});

test('migration metadata-only schema is allowlisted with exact feature checksum', () => {
  const migration = read('module/rds/migrations/056_chat_message_deliveries.sql');
  const checksum = createHash('sha256').update(migration).digest('hex');
  assert.ok(read('module/rds/schema.ts').includes(`'056', '${checksum}'`));
  assert.ok(read('module/rds/index.ts').includes("'weacon_chat_message_deliveries'"));
  assert.match(migration, /UNIQUE KEY[^\n]+\(`chat_id`, `message_id`\)/);
  assert.doesNotMatch(migration, /prompt_text|payload_json|\bALTER\b|\bDROP\b/);
});


test('queue already claimed by drainer rolls back the new receipt, while atomic claim wins once', async () => {
  for (const status of ['dispatching', 'running', 'steering', 'cancelled']) {
    const { ledger, queue } = fixture();
    queue()[0].status = status;
    await assert.rejects(ledger.reserveChatDelivery(input), /已派发/);
    assert.equal(await ledger.getChatDelivery('owner', 'chat', 'message'), null);
    assert.equal(queue()[0].status, status);
  }
  const { ledger, queue } = fixture();
  const results = await Promise.allSettled([
    ledger.reserveChatDelivery(input),
    ledger.reserveChatDelivery({ ...input, messageId: 'competing-message' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(queue()[0].status, 'steering');
  assert.equal(await ledger.getChatDelivery('owner', 'chat', 'competing-message'), null);
});

test('queue owner/chat mismatch cannot leave an orphaned receipt or mutate queue', async () => {
  for (const change of [{ ownerSsoId: 'other' }, { chatId: 'other' }, { sourceQueueId: 'missing' }]) {
    const { ledger, queue } = fixture();
    await assert.rejects(ledger.reserveChatDelivery({ ...input, ...change }), /已派发/);
    assert.equal(await ledger.getChatDelivery(change.ownerSsoId ?? 'owner', change.chatId ?? 'chat', 'message'), null);
    assert.equal(queue()[0].status, 'queued');
  }
});


test('definitely rejected queue delivery can retry with a fresh UUID; old polls cannot release the new claim', async () => {
  const { ledger, queue } = fixture();
  await ledger.reserveChatDelivery(input);
  await ledger.settleChatDelivery({ ...input, status: 'rejected', error: 'AWAITING_USER' });
  assert.equal(queue()[0].status, 'queued');
  const retry = { ...input, messageId: 'retry-message', runId: 'next-run' };
  assert.equal((await ledger.reserveChatDelivery(retry)).created, true);
  assert.equal(queue()[0].steeringMessageId, 'retry-message');
  assert.equal((await ledger.getChatDelivery('owner', 'chat', 'message')).status, 'rejected');
  // A slow status poll for the old rejection must not reopen the current FIFO item.
  await ledger.settleChatDelivery({ ...input, status: 'rejected' });
  assert.equal(queue()[0].status, 'steering');
  assert.equal(queue()[0].steeringMessageId, 'retry-message');
  await ledger.settleChatDelivery({ ...retry, status: 'accepted' });
  assert.equal(queue()[0].status, 'cancelled');
});

test('unknown queue delivery cannot be retried under a new UUID', async () => {
  const { ledger, queue } = fixture();
  await ledger.reserveChatDelivery(input);
  await ledger.settleChatDelivery({ ...input, status: 'unknown' });
  await assert.rejects(ledger.reserveChatDelivery({ ...input, messageId: 'retry' }), /已派发/);
  assert.equal(queue()[0].status, 'steering');
  assert.equal(queue()[0].steeringMessageId, input.messageId);
  assert.equal(await ledger.getChatDelivery('owner', 'chat', 'retry'), null);
});
