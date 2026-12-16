import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeClaudeEffort, parseClaudeEfforts, supportedClaudeEfforts } from '../dist/actions/claude-effort.js';
import { readClaudeChatSettings, writeClaudeChatEffort, writeClaudeChatModel } from '../dist/actions/claude-chat-settings.js';
import { claudeChatSettingsFile } from '../dist/actions/provider-homes.js';
import { listActiveChatIds, shutdownActiveChatTurns, taskChatSend } from '../dist/actions/tasks.js';

const allLevels = ['low', 'medium', 'high', 'xhigh', 'max'];
const modernHelp = '  --effort <level>  Effort level for the current session\n                     (low, medium, high, xhigh, max)\n  --model <model>  Model';

test('discovers only effort levels declared by the CLI and validates inputs strictly', () => {
  assert.deepEqual(parseClaudeEfforts(modernHelp), allLevels);
  assert.deepEqual(parseClaudeEfforts('  --effort <level> level (low, medium, high)\n  --model <model> max'), ['low', 'medium', 'high']);
  assert.deepEqual(parseClaudeEfforts('--model <model> max\n'), []);
  assert.deepEqual(parseClaudeEfforts('  --effort <level> level\n  --model <model> high'), []);
  assert.equal(normalizeClaudeEffort(' HIGH '), 'high');
  assert.equal(normalizeClaudeEffort('default'), undefined);
  for (const value of ['', null, {}, ['high'], 'high --model evil', '../high', 'MAXIMUM']) {
    assert.throws(() => normalizeClaudeEffort(value), /unsupported Claude effort/);
  }
});

function fixture(t, help = modernHelp, helpDelay = 0) {
  const saved = Object.fromEntries(['HOME', 'PATH', 'WEACON_URL', 'CLAUDE_CONFIG_DIR', 'WEACON_CLAUDE_CONFIG_DIR'].map((key) => [key, process.env[key]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-effort-'));
  const bin = path.join(home, 'bin');
  const log = path.join(home, 'argv.jsonl');
  const helpLog = path.join(home, 'help.jsonl');
  const hold = path.join(home, 'hold');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', 'task-effort', 'worktree'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const globalSettings = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(globalSettings, '{"effortLevel":"medium","model":"global"}\n');
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  fs.appendFileSync(${JSON.stringify(helpLog)}, 'help\\n');
  setTimeout(() => { console.log(${JSON.stringify(help)}); process.exit(0); }, ${helpDelay});
  return;
}
if (args.includes('--no-session-persistence')) {
  console.log(JSON.stringify({type:'system',subtype:'init',slash_commands:['model','effort'],skills:[],plugins:[]}));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
process.stdin.once('data', () => {
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(hold)})) return;
    clearInterval(timer);
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'done'}));
    process.exit(0);
  }, 20);
});
`, { mode: 0o700 });
  process.env.HOME = home;
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  for (const key of ['WEACON_URL', 'CLAUDE_CONFIG_DIR', 'WEACON_CLAUDE_CONFIG_DIR']) delete process.env[key];
  t.after(async () => {
    await shutdownActiveChatTurns();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const action = (operation, extra = {}) => taskChatSend({ taskId: 'task-effort', chatId: 'chat-effort', operation, ...extra });
  const select = (effort, extra = {}) => action('command', { command: 'effort', args: { effort }, ...extra });
  const records = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return { home, hold, globalSettings, action, select, records, helpLog };
}

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(predicate(), 'mock Claude did not reach the expected state');
}

test('help probes share one asynchronous subprocess without blocking other chats', async (t) => {
  const { helpLog } = fixture(t, modernHelp, 100);
  let timerRan = false;
  setTimeout(() => { timerRan = true; }, 0);
  const results = await Promise.all([supportedClaudeEfforts(), supportedClaudeEfforts(), supportedClaudeEfforts()]);
  assert.equal(timerRan, true);
  assert.deepEqual(results, [allLevels, allLevels, allLevels]);
  assert.equal(fs.readFileSync(helpLog, 'utf8'), 'help\n');
  assert.deepEqual(await supportedClaudeEfforts(), allLevels);
  assert.equal(fs.readFileSync(helpLog, 'utf8'), 'help\n');
});

test('persists effort per chat/task, preserves model, and never changes global config', async (t) => {
  const { globalSettings, action, select } = fixture(t);
  writeClaudeChatModel('task-effort', 'chat-effort', 'sonnet');
  assert.deepEqual((await select('high')).result, { command: 'effort', effort: 'high' });
  assert.equal(readClaudeChatSettings('task-effort', 'chat-effort').model, 'sonnet');
  assert.equal(readClaudeChatSettings('task-effort', 'chat-other').effort, undefined);
  assert.equal(readClaudeChatSettings('task-other', 'chat-effort').effort, undefined);
  const file = claudeChatSettingsFile('task-effort', 'chat-effort');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const before = fs.readFileSync(file, 'utf8');
  for (const value of ['', null, {}, 'high --help']) assert.equal((await select(value)).ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const options = await action('options');
  assert.deepEqual(options.result.efforts, ['default', ...allLevels]);
  assert.equal(options.result.currentEffort, 'high');
  assert.equal(options.result.commands.filter((command) => command.name === 'effort').length, 1);
  assert.deepEqual((await select('default')).result, { command: 'effort', effort: 'default' });
  assert.equal(readClaudeChatSettings('task-effort', 'chat-effort').model, 'sonnet');
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')), 'effort'), false);
  assert.equal(fs.readFileSync(globalSettings, 'utf8'), '{"effortLevel":"medium","model":"global"}\n');
});

test('passes effort to first and resumed child processes; changes while active apply next turn', async (t) => {
  const { hold, action, select, records } = fixture(t);
  const sessionId = '11111111-1111-4111-8111-111111111111';
  assert.equal((await select('high')).ok, true);
  fs.writeFileSync(hold, '');
  assert.equal((await action('turn', { sessionId, text: 'first' })).ok, true);
  await until(() => records().length === 1);
  assert.equal(listActiveChatIds().includes('chat-effort'), true);
  assert.equal((await select('low')).ok, true);
  assert.equal((await action('options')).result.currentEffort, 'low');
  const first = records()[0];
  assert.equal(first[first.indexOf('--effort') + 1], 'high');
  assert.equal(first[first.indexOf('--session-id') + 1], sessionId);
  fs.rmSync(hold);
  await until(() => !listActiveChatIds().includes('chat-effort'));
  assert.equal((await action('turn', { sessionId, text: 'resume', resume: true })).ok, true);
  await until(() => records().length === 2 && !listActiveChatIds().includes('chat-effort'));
  const resumed = records()[1];
  assert.equal(resumed[resumed.indexOf('--effort') + 1], 'low');
  assert.equal(resumed[resumed.indexOf('--resume') + 1], sessionId);
  assert.equal((await select('default')).ok, true);
  assert.equal((await action('turn', { sessionId, text: 'inherit', resume: true })).ok, true);
  await until(() => records().length === 3 && !listActiveChatIds().includes('chat-effort'));
  assert.equal(records()[2].includes('--effort'), false);
});

test('old CLI hides effort, rejects unsupported selections, and keeps ordinary/default turns usable', async (t) => {
  const { action, select, records } = fixture(t, '  --model <model>  Model');
  const options = await action('options');
  assert.deepEqual(options.result.efforts, []);
  assert.equal(options.result.currentEffort, 'default');
  assert.equal(options.result.commands.some((command) => command.name === 'effort'), false);
  assert.equal((await select('high')).ok, false);
  writeClaudeChatEffort('task-effort', 'chat-effort', 'high');
  assert.equal((await action('turn', { sessionId: '11111111-1111-4111-8111-111111111111', text: 'blocked' })).ok, false);
  assert.equal(records().length, 0);
  assert.equal((await select('default')).ok, true);
  assert.equal((await action('turn', { sessionId: '11111111-1111-4111-8111-111111111111', text: 'ordinary' })).ok, true);
  await until(() => records().length === 1 && !listActiveChatIds().includes('chat-effort'));
  assert.equal(records()[0].includes('--effort'), false);
});

test('CLI with fewer effort levels does not advertise or accept newer levels', async (t) => {
  const { action, select } = fixture(t, '  --effort <level> Effort level (low, medium, high)\n  --model <model> Model');
  assert.deepEqual((await action('options')).result.efforts, ['default', 'low', 'medium', 'high']);
  assert.equal((await select('high')).ok, true);
  for (const effort of ['xhigh', 'max']) assert.equal((await select(effort)).ok, false);
  assert.equal(readClaudeChatSettings('task-effort', 'chat-effort').effort, 'high');
});
