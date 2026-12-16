import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listActivePiChatIds, piAssistantHistoryContent, piCollaborationPrompt, piContextEventFromStats, platformEventFromPi, readPiHistory, taskChatSendPi } from '../dist/actions/pi-chat.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'src/actions/pi-chat.ts'), 'utf8');
const loggerSource = fs.readFileSync(path.join(root, 'src/logger.ts'), 'utf8');

test('Pi installs process listeners without awaiting the started callback', () => {
  assert.doesNotMatch(source, /await report\('started'/);
  assert.match(source, /child\.once\('error'/);
  assert.match(source, /child\.once\('close'/);
  assert.match(source, /spawnError\?\.message/);
});

test('Pi history preserves assistant text and tool calls', () => {
  assert.deepEqual(piAssistantHistoryContent([
    { type: 'text', text: 'checking' },
    { type: 'toolCall', id: 'tool-1', name: 'read', arguments: { path: 'a.ts' } },
  ]), [
    { type: 'text', text: 'checking' },
    { type: 'tool_use', id: 'tool-1', name: 'read', input: { path: 'a.ts' } },
  ]);
});

test('Pi adapts messages, tools, and compaction to provider-neutral timeline events', () => {
  assert.equal(platformEventFromPi({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }).params.item.type, 'agentMessage');
  assert.equal(platformEventFromPi({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a' } }).params.item.type, 'mcpToolCall');
  assert.equal(platformEventFromPi({ type: 'compaction_start', reason: 'threshold' }).params.item.type, 'contextCompaction');
  assert.equal(platformEventFromPi({ type: 'compaction_end', reason: 'threshold', aborted: false }).method, 'item/completed');
  assert.equal(platformEventFromPi({ type: 'compaction_end', aborted: false, errorMessage: 'failed' }).params.item.status, 'failed');
});

test('Pi emits only provider-owned context usage from RPC session stats', () => {
  const event = piContextEventFromStats({ contextUsage: { tokens: 65, contextWindow: 1000000, percent: 0.0065 } });
  assert.equal(event.params.tokenUsage.last.totalTokens, 65);
  assert.equal(event.params.tokenUsage.modelContextWindow, 1000000);
  const unknown = piContextEventFromStats({ contextUsage: { tokens: null, contextWindow: 1000000, percent: null } });
  assert.equal(unknown.params.tokenUsage.last, undefined);
  assert.equal(unknown.params.tokenUsage.modelContextWindow, 1000000);
  assert.equal(piContextEventFromStats({}), null);
});

test('Pi turn has independent attachment, authorization, plan, and RPC compaction paths', () => {
  assert.match(source, /resolveChatResources\(chatId, payload\.resources\)/);
  assert.match(source, /fullAccess \? '--approve' : '--no-approve'/);
  assert.match(source, /args\.push\('--provider', 'weacon', '--model', weaconModel\)/);
  assert.match(source, /planMode \|\| !fullAccess/);
  assert.match(source, /'read,grep,find,ls'/);
  assert.match(source, /fs\.readFileSync\(absolutePath\)\.toString\('base64'\)/);
  assert.match(source, /'--mode', 'rpc'/);
  assert.match(source, /type: 'get_session_stats'/);
  assert.match(source, /piEvent\.type === 'agent_settled'/);
  assert.match(source, /protocol: 'pi-rpc-v1'/);
  assert.doesNotMatch(source, /pi-json-v1/);
  assert.doesNotMatch(source, /128_000|configuredContextWindow/);
  assert.match(source, /type: 'compact'/);
});

test('Pi options trusts the selected project and returns native project skills', async (t) => {
  const previous = {
    home: process.env.HOME,
    path: process.env.PATH,
    piDir: process.env.PI_CODING_AGENT_DIR,
    argvLog: process.env.WEACON_PI_TEST_ARGV_LOG,
    cwdLog: process.env.WEACON_PI_TEST_CWD_LOG,
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-options-'));
  const bin = path.join(home, 'bin');
  const argvLog = path.join(home, 'argv.json');
  const cwdLog = path.join(home, 'cwd.txt');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi'), `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.writeFileSync(process.env.WEACON_PI_TEST_ARGV_LOG, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(process.env.WEACON_PI_TEST_CWD_LOG, process.cwd());
if (process.argv.includes('--version')) {
  process.stdout.write('1.0.0\\n');
  process.exit(0);
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_commands') process.stdout.write(JSON.stringify({
    type: 'response', id: command.id, command: 'get_commands', success: true,
    data: { commands: [
      { name: 'skill:user-skill', description: 'User skill', source: 'skill', location: 'user' },
      { name: 'skill:project-skill', description: 'Project skill', source: 'skill', sourceInfo: { scope: 'project' } },
      { name: 'template', description: 'Not a skill', source: 'prompt' },
    ] },
  }) + '\\n');
});
process.on('SIGTERM', () => process.exit(0));
`);
  fs.chmodSync(path.join(bin, 'pi'), 0o755);
  process.env.HOME = home;
  process.env.PATH = `${bin}:${previous.path ?? ''}`;
  process.env.WEACON_PI_TEST_ARGV_LOG = argvLog;
  process.env.WEACON_PI_TEST_CWD_LOG = cwdLog;
  delete process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.path === undefined) delete process.env.PATH; else process.env.PATH = previous.path;
    if (previous.piDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.piDir;
    if (previous.argvLog === undefined) delete process.env.WEACON_PI_TEST_ARGV_LOG; else process.env.WEACON_PI_TEST_ARGV_LOG = previous.argvLog;
    if (previous.cwdLog === undefined) delete process.env.WEACON_PI_TEST_CWD_LOG; else process.env.WEACON_PI_TEST_CWD_LOG = previous.cwdLog;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const taskId = 'task-pi-options';
  const chatId = 'chat-pi-options';
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree', 'repo'), { recursive: true });
  const result = await taskChatSendPi({ operation: 'options', taskId, chatId, cwdPath: 'repo' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.result.skills, [
    { name: 'user-skill', label: 'user-skill', description: 'User skill', location: 'user', origin: { scope: 'user' } },
    { name: 'project-skill', label: 'project-skill', description: 'Project skill', location: 'project', origin: { scope: 'project' } },
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(argvLog, 'utf8')), ['--mode', 'rpc', '--approve', '--no-session', '--no-extensions', '--no-prompt-templates', '--no-themes', '--offline']);
  assert.equal(fs.readFileSync(cwdLog, 'utf8'), path.join(home, '.weacon', 'tasks', taskId, 'worktree', 'repo'));
});

test('Pi RPC turn waits for settled before requesting provider-owned context stats', async (t) => {
  const previous = {
    home: process.env.HOME,
    path: process.env.PATH,
    piDir: process.env.PI_CODING_AGENT_DIR,
    weaconUrl: process.env.WEACON_URL,
    commandLog: process.env.WEACON_PI_TEST_COMMAND_LOG,
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-rpc-turn-'));
  const bin = path.join(home, 'bin');
  const commandLog = path.join(home, 'commands.jsonl');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi'), `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const output = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (process.argv.includes('--version')) {
  process.stdout.write('1.0.0\\n');
  process.exit(0);
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  fs.appendFileSync(process.env.WEACON_PI_TEST_COMMAND_LOG, JSON.stringify(command) + '\\n');
  if (command.type === 'get_state') output({ type: 'response', id: command.id, command: 'get_state', success: true, data: { model: { provider: 'anthropic', id: 'claude-opus-4-8', contextWindow: 1000000 } } });
  if (command.type === 'prompt') {
    output({ type: 'response', id: command.id, command: 'prompt', success: true });
    output({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] } });
    output({ type: 'agent_settled' });
  }
  if (command.type === 'get_session_stats') output({ type: 'response', id: command.id, command: 'get_session_stats', success: true, data: { contextUsage: { tokens: 42, contextWindow: 1000000, percent: 0.0042 } } });
});
process.on('SIGTERM', () => process.exit(0));
`);
  fs.chmodSync(path.join(bin, 'pi'), 0o755);
  process.env.HOME = home;
  process.env.PATH = `${bin}:${previous.path ?? ''}`;
  process.env.WEACON_PI_TEST_COMMAND_LOG = commandLog;
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.WEACON_URL;
  t.after(() => {
    if (previous.home === undefined) delete process.env.HOME; else process.env.HOME = previous.home;
    if (previous.path === undefined) delete process.env.PATH; else process.env.PATH = previous.path;
    if (previous.piDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.piDir;
    if (previous.weaconUrl === undefined) delete process.env.WEACON_URL; else process.env.WEACON_URL = previous.weaconUrl;
    if (previous.commandLog === undefined) delete process.env.WEACON_PI_TEST_COMMAND_LOG; else process.env.WEACON_PI_TEST_COMMAND_LOG = previous.commandLog;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const taskId = 'task-pi-rpc';
  const chatId = 'chat-pi-rpc';
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
  const result = await taskChatSendPi({ taskId, chatId, sessionId: '99999999-9999-4999-8999-999999999999', text: 'hello' });
  assert.equal(result.ok, true);
  const deadline = Date.now() + 3_000;
  while (listActivePiChatIds().includes(chatId) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(listActivePiChatIds().includes(chatId), false);
  const commands = fs.readFileSync(commandLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(commands.map((command) => command.type), ['get_state', 'get_state', 'prompt', 'get_session_stats']);
});

test('Pi explicitly injects the current collaboration mode on every turn', () => {
  assert.match(piCollaborationPrompt(true), /Current collaboration mode is Plan/);
  assert.match(piCollaborationPrompt(true), /Do not modify files or run shell commands/);
  assert.match(piCollaborationPrompt(false), /Current collaboration mode is Default/);
  assert.match(piCollaborationPrompt(false), /supersedes any earlier Plan mode instruction/);
  assert.match(source, /args\.push\('--append-system-prompt', \[piCollaborationPrompt\(planMode\)/);
  assert.match(source, /requirementSystemPrompt/);
});

test('Pi native history uses the Platform event contract and restores compaction entries', (t) => {
  const previousHome = process.env.HOME;
  const previousPiDir = process.env.PI_CODING_AGENT_DIR;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-history-'));
  process.env.HOME = home;
  delete process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousPiDir;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const taskId = 'task-pi-history';
  const chatId = 'chat-pi-history';
  const sessionId = '88888888-8888-4888-8888-888888888888';
  const sessions = path.join(home, '.weacon', 'tasks', taskId, 'sessions', 'pi', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `${sessionId}.jsonl`), [
    JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-08-11T00:00:00.000Z', cwd: '/tmp' }),
    JSON.stringify({ type: 'message', timestamp: '2026-08-11T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
    JSON.stringify({ type: 'compaction', id: 'compact-1', timestamp: '2026-08-11T00:00:02.000Z', summary: 'summary', firstKeptEntryId: 'x', tokensBefore: 1000 }),
    JSON.stringify({ type: 'message', timestamp: '2026-08-11T00:00:03.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tool-history', name: 'read', arguments: { path: 'a.ts' } }, { type: 'text', text: 'done' }], provider: 'weacon', model: 'test', usage: { totalTokens: 20 } } }),
    JSON.stringify({ type: 'message', timestamp: '2026-08-11T00:00:04.000Z', message: { role: 'toolResult', toolCallId: 'tool-history', content: [{ type: 'text', text: 'contents' }], isError: false } }),
    '',
  ].join('\n'));
  const history = readPiHistory(taskId, chatId, sessionId);
  assert.equal(history.events[0].type, 'started');
  assert.equal(history.events[0].action_id, `native-pi:${sessionId}`);
  assert.equal(history.events[0].created_at, '2026-08-11T00:00:01.000Z');
  assert.equal(history.events[1].payload.event.params.item.type, 'contextCompaction');
  assert.equal(history.events[1].payload.event.method, 'item/completed');
  const restoredResult = history.events.find((event) => event.payload.event?.params?.item?.result === 'contents');
  assert.equal(restoredResult.payload.event.params.item.tool, 'read');
  assert.deepEqual(restoredResult.payload.event.params.item.arguments, { path: 'a.ts' });
});

test('Pi manual compaction callbacks are not classified as chat turns', () => {
  assert.match(source, /protocol: 'pi-rpc-v1', operation: 'compact'/);
  assert.match(source, /report\('started', \{ cwd, text: '' \}\)/);
});

test('Pi native history responses are summarized in the local action audit log', () => {
  const historyGuard = loggerSource.match(/if \(\s*\(req\.type === 'task-chat-send'[\s\S]*?&& operation === 'history'/)?.[0] ?? '';
  assert.match(historyGuard, /req\.type === 'task-chat-send-pi'/);
  assert.match(loggerSource, /eventCount: Array\.isArray\(history\.events\) \? history\.events\.length : 0/);
});
