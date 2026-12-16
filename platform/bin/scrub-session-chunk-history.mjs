#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const BATCH_SIZE = 200;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELP = `Usage: pnpm maintenance:scrub-session-chunks [--max-batches N] [--checkpoint PATH]

Explicitly scrub legacy session-transfer bytes from weacon_action_dispatches.
Each run scans at most 100 batches of 200 primary keys, pausing 250 ms per batch.
Run the same command again to resume. Completed checkpoints perform no DB work.
Only rows last updated at least one day before the first run are eligible.
After retiring old writers, wait a day before starting a final cleanup pass.
Use a NEW checkpoint path for a later pass; new/recent rows are outside this pass.
Uses the same WEACON_DB_* settings as the application.
`;

export function parseOptions(args) {
  const options = { maxBatches: 100 };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg !== '--max-batches' && arg !== '--checkpoint') throw new Error(`Unknown argument: ${arg}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--checkpoint') options.checkpoint = path.resolve(value);
    else {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 1000) {
        throw new Error('--max-batches must be an integer between 1 and 1000');
      }
      options.maxBatches = Number(value);
    }
  }
  return options;
}

export function validateCheckpoint(state, target) {
  if (state.version !== 1 || state.target !== target
    || typeof state.after !== 'string' || typeof state.upper !== 'string'
    || state.after.length > 64 || state.upper.length > 64
    || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/.test(state.cutoff)
    || typeof state.done !== 'boolean'
    || !Number.isSafeInteger(state.scanned) || state.scanned < 0
    || !Number.isSafeInteger(state.updated) || state.updated < 0) {
    throw new Error('Invalid checkpoint or checkpoint belongs to another database');
  }
  return state;
}

/** Fixed upper bound/cutoff; persist only AFTER a successful, idempotent UPDATE. */
export async function scrubHistory({ query, execute, save, target, checkpoint, maxBatches = 100,
  wait = () => pause(250), report = () => {} }) {
  let state = checkpoint && validateCheckpoint(checkpoint, target);
  if (state?.done) return state;
  if (!state) {
    const [bounds] = await query(
      `SELECT action_id, DATE_FORMAT(CURRENT_TIMESTAMP(3) - INTERVAL 1 DAY, '%Y-%m-%d %H:%i:%s.%f') AS cutoff
         FROM weacon_action_dispatches FORCE INDEX (PRIMARY) ORDER BY action_id DESC LIMIT 1`,
      [],
    );
    state = { version: 1, target, after: '', upper: bounds?.action_id ?? '',
      cutoff: bounds?.cutoff ?? '1970-01-01 00:00:00.000000', scanned: 0, updated: 0, done: !bounds };
    await save(state);
    if (state.done) return state;
  }
  for (let batch = 0; batch < maxBatches; batch++) {
    // No JSON or action filters here: even a batch with zero eligible rows
    // advances. Scans are bounded primary-key ranges, including at end of data.
    const rows = await query(
      `SELECT action_id FROM weacon_action_dispatches FORCE INDEX (PRIMARY)
        WHERE action_id > ? AND action_id <= ? ORDER BY action_id ASC LIMIT ${BATCH_SIZE}`,
      [state.after, state.upper],
    );
    if (!rows.length) {
      state = { ...state, done: true };
      await save(state);
      break;
    }
    const result = await execute(
      `UPDATE weacon_action_dispatches SET
         request_payload = JSON_REMOVE(request_payload, '$.dataBase64'),
         response_body = JSON_REMOVE(response_body, '$.result.dataBase64', '$.dataBase64'),
         updated_at = updated_at
        WHERE action_id IN (${rows.map(() => '?').join(',')}) AND updated_at <= ?
          AND action_type = 'chat-session-transfer'
          AND JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.operation')) IN ('download-read','export-read','upload-chunk')
          AND (JSON_CONTAINS_PATH(request_payload, 'one', '$.dataBase64') = 1
            OR JSON_CONTAINS_PATH(response_body, 'one', '$.result.dataBase64', '$.dataBase64') = 1)`,
      [...rows.map((row) => row.action_id), state.cutoff],
    );
    state = { ...state, after: rows.at(-1).action_id,
      scanned: state.scanned + rows.length, updated: state.updated + result.affectedRows };
    await save(state);
    report(state);
    await wait();
  }
  return state;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  const rds = await import('../module/rds/index.ts');
  const { databaseSettings } = await import('../module/db/settings.mjs');
  const { host, port, database } = databaseSettings();
  const target = JSON.stringify({ mode: 'local', host, port, database });
  const key = createHash('sha256').update(target).digest('hex').slice(0, 16);
  const checkpointPath = options.checkpoint
    ?? path.join(ROOT, '.weacon-runtime/maintenance', `session-chunk-history-${key}.json`);
  try {
    let checkpoint;
    try { checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const state = await scrubHistory({
      query: rds.queryWeaconRows, execute: rds.executeWeacon,
      target, checkpoint, maxBatches: options.maxBatches,
      save: async (value) => {
        await mkdir(path.dirname(checkpointPath), { recursive: true });
        const temp = `${checkpointPath}.${process.pid}.tmp`;
        await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
        await rename(temp, checkpointPath);
      },
      report: ({ scanned, updated }) => console.log(JSON.stringify({ scanned, updated })),
    });
    console.log(JSON.stringify({ checkpoint: checkpointPath, ...state }));
    if (!state.done) console.log('Batch budget reached. Run the same command again to resume.');
  } finally {
    await rds.closeRdsClient();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
