import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chatSessionTransfer } from '../../dist/actions/chat-session-transfer.js';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-fork-native-'));
const home = path.join(root, 'home');
fs.mkdirSync(home);
const taskId = 'task-claude-native';
const nativeHome = path.join(home, '.weacon/tasks', taskId, 'sessions/claude');
const project = path.join(nativeHome, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(project, { recursive: true });
const sessionId = crypto.randomUUID();
const newSessionId = crypto.randomUUID();
const u = crypto.randomUUID();
const a = crypto.randomUUID();
const now = new Date().toISOString();
const common = { cwd: root, sessionId, version: '2.1.216', userType: 'external', isSidechain: false, timestamp: now };
fs.writeFileSync(path.join(project, sessionId + '.jsonl'), [
    { ...common, type: 'user', uuid: u, parentUuid: null, message: { role: 'user', content: 'native Claude current request' } },
    { ...common, type: 'assistant', uuid: a, parentUuid: u, message: { id: 'msg_old', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'current partial answer' }, { type: 'tool_use', id: 'pending-tool', name: 'Bash', input: { command: 'echo must-not-run' } }] } }
].map(JSON.stringify).join('\n') + '\n');
const oldHome = process.env.HOME;
process.env.HOME = home;
const fork = await chatSessionTransfer({ operation: 'fork-native', provider: 'claude-code', taskId, chatId: crypto.randomUUID(), newChatId: crypto.randomUUID(), sessionId, newSessionId });
process.env.HOME = oldHome;
assert(fork.ok, fork.error);
const bodies = [];
const server = http.createServer(async (req, res) => { const chunks = []; for await (const c of req)
    chunks.push(c); const body = Buffer.concat(chunks).toString(); if (!req.url.startsWith('/v1/messages')) {
    res.writeHead(200);
    res.end('{}');
    return;
} bodies.push(body); res.writeHead(200, { 'Content-Type': 'text/event-stream' }); const send = (type, payload) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n'); send('message_start', { message: { id: 'msg_test', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-5', stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }); send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }); send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'native Claude fork continuation OK' } }); send('content_block_stop', { index: 0 }); send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }); send('message_stop', {}); res.end(); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const child = spawn('claude', ['-p', 'continue the fork', '--resume', newSessionId, '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-5', '--tools', '', '--strict-mcp-config'], { cwd: root, env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: nativeHome, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'test', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '', errors = '';
child.stdout.on('data', c => output += c);
child.stderr.on('data', c => errors += c);
const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
try {
    const code = await new Promise(r => child.on('exit', r));
    assert.equal(code, 0, errors || output);
    assert(bodies.some(b => b.includes('native Claude current request')));
    assert(bodies.some(b => b.includes('Tool result unavailable at the fork snapshot boundary')));
    assert(output.includes('native Claude fork continuation OK'));
    console.log(JSON.stringify({ provider: 'claude-code', resumed: true, continued: true, includesCurrent: true, toolNotReplayed: true }));
}
catch (e) {
    console.error(e.message);
    process.exitCode = 1;
}
finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
}
