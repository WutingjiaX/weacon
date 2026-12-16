import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { nextReportDelay, OFFLINE_REPORT_INTERVAL_MS, ONLINE_REPORT_INTERVAL_MS } from '../dist/report.js';
import { pruneAgentLogs, readActionHistory } from '../dist/logger.js';
import { pruneReverseInbox } from '../dist/reverse-channel.js';

test('DevBox heartbeat retries transient failures quickly and caps sustained backoff', () => {
  assert.equal(nextReportDelay(true), ONLINE_REPORT_INTERVAL_MS);
  assert.equal(nextReportDelay(false, 1, () => 1), 2_000);
  assert.equal(nextReportDelay(false, 100, () => 1), OFFLINE_REPORT_INTERVAL_MS);
  assert.equal(ONLINE_REPORT_INTERVAL_MS, 5_000);
  assert.equal(OFFLINE_REPORT_INTERVAL_MS, 60_000);
});

test('agent action logs older than seven days are removed', async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-log-retention-'));
  process.env.HOME = home;
  try {
    const root = path.join(home, '.weacon', 'agent-log');
    for (const day of ['2026-07-01', '2026-07-16', '2026-07-20']) {
      fs.mkdirSync(path.join(root, day), { recursive: true });
      fs.writeFileSync(path.join(root, day, 'actions.log'), 'entry\n');
    }
    await pruneAgentLogs(new Date('2026-07-23T12:00:00'));
    assert.equal(fs.existsSync(path.join(root, '2026-07-01')), false);
    assert.equal(fs.existsSync(path.join(root, '2026-07-16')), false);
    assert.equal(fs.existsSync(path.join(root, '2026-07-20')), true);
  } finally {
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('action history is reconstructed from local JSONL without logging the read', async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-action-history-'));
  process.env.HOME = home;
  try {
    const now = new Date();
    const today = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    ].join('-');
    const root = path.join(home, '.weacon', 'agent-log', today);
    fs.mkdirSync(root, { recursive: true });
    const rows = [
      { ts: '2026-07-28T01:00:00.000Z', actionId: 'run-1', actionType: 'repo-clone', level: 'info', stage: 'request', data: { payload: { name: 'repo' } } },
      { ts: '2026-07-28T01:00:01.000Z', actionId: 'run-1', actionType: 'repo-clone', level: 'info', stage: 'callback:progress', data: { stage: 'progress', payload: { text: '50%' } } },
      { ts: '2026-07-28T01:00:02.000Z', actionId: 'run-1', actionType: 'repo-clone', level: 'info', stage: 'callback:done', data: { stage: 'done', payload: { ok: true } } },
      { ts: '2026-07-28T01:00:03.000Z', actionId: 'other', actionType: 'ping', level: 'info', stage: 'response', data: { ok: true } },
    ];
    fs.writeFileSync(path.join(root, 'actions.log'), `${rows.map(JSON.stringify).join('\n')}\n`);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const oldRoot = path.join(home, '.weacon', 'agent-log', [
      yesterday.getFullYear(),
      String(yesterday.getMonth() + 1).padStart(2, '0'),
      String(yesterday.getDate()).padStart(2, '0'),
    ].join('-'));
    fs.mkdirSync(oldRoot, { recursive: true });
    fs.writeFileSync(path.join(oldRoot, 'actions.log'), `${JSON.stringify({
      ...rows[0],
      stage: 'msg',
      msg: 'must not be loaded',
    })}\n`);
    assert.deepEqual((await readActionHistory('run-1')).map((event) => event.type), ['request', 'progress', 'done']);
    assert.deepEqual((await readActionHistory('run-1'))[1].payload, { text: '50%' });
  } finally {
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('local-device inbox deletes reported and entries older than seven days', () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-inbox-retention-'));
  process.env.HOME = home;
  try {
    const root = path.join(home, '.weacon', 'action-inbox');
    fs.mkdirSync(root, { recursive: true });
    const action = (actionId) => ({ actionId, deliverySeq: 1, type: 'test', payload: {} });
    fs.writeFileSync(path.join(root, 'reported001.json'), JSON.stringify({
      action: action('reported001'), state: 'completed', receivedAt: '2026-07-23T00:00:00Z', reported: true,
    }));
    fs.writeFileSync(path.join(root, 'expired001.json'), JSON.stringify({
      action: action('expired001'), state: 'completed', receivedAt: '2026-07-01T00:00:00Z', reported: false,
    }));
    fs.writeFileSync(path.join(root, 'pending001.json'), JSON.stringify({
      action: action('pending001'), state: 'completed', receivedAt: '2026-07-22T00:00:00Z', reported: false,
    }));
    pruneReverseInbox(new Date('2026-07-23T12:00:00Z').getTime());
    assert.equal(fs.existsSync(path.join(root, 'reported001.json')), false);
    assert.equal(fs.existsSync(path.join(root, 'expired001.json')), false);
    assert.equal(fs.existsSync(path.join(root, 'pending001.json')), true);
  } finally {
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
