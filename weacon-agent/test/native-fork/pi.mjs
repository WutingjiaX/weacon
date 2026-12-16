import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chatSessionTransfer } from '../../dist/actions/chat-session-transfer.js';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-fork-native-'));
const home = path.join(root, 'home');
const taskId = 'task-pi-native';
const nativeHome = path.join(home, '.weacon/tasks', taskId, 'sessions/pi');
const sessions = path.join(nativeHome, 'sessions');
fs.mkdirSync(sessions, { recursive: true });
const bodies = [];
const server = http.createServer(async (req, res) => { const chunks = []; for await (const c of req)
    chunks.push(c); bodies.push(Buffer.concat(chunks).toString()); res.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (const part of [{ delta: { role: 'assistant', content: 'native Pi fork continuation OK' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }])
    res.write('data: ' + JSON.stringify({ id: 'chat-test', object: 'chat.completion.chunk', created: 0, model: 'fork-test', choices: [{ index: 0, ...part }] }) + '\n\n'); res.end('data: [DONE]\n\n'); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const piGlobal = path.join(home, '.pi/agent');
fs.mkdirSync(piGlobal, { recursive: true });
fs.writeFileSync(path.join(piGlobal, 'models.json'), JSON.stringify({ providers: { fork_test: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'test', models: [{ id: 'fork-test', name: 'Fork test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }] } } }));
const sessionId = crypto.randomUUID(), newSessionId = crypto.randomUUID();
const stamp = new Date().toISOString();
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
fs.writeFileSync(path.join(sessions, sessionId + '.jsonl'), [{ type: 'session', version: 3, id: sessionId, timestamp: stamp, cwd: root }, { type: 'message', id: 'u1', parentId: null, timestamp: stamp, message: { role: 'user', content: [{ type: 'text', text: 'native Pi current request' }], timestamp: Date.now() } }, { type: 'message', id: 'a1', parentId: 'u1', timestamp: stamp, message: { role: 'assistant', api: 'openai-completions', provider: 'fork_test', model: 'fork-test', stopReason: 'toolUse', usage, timestamp: Date.now(), content: [{ type: 'text', text: 'current partial answer' }, { type: 'toolCall', id: 'pending-tool', name: 'bash', arguments: { command: 'echo must-not-run' } }] } }].map(JSON.stringify).join('\n') + '\n');
const oldHome = process.env.HOME;
process.env.HOME = home;
const fork = await chatSessionTransfer({ operation: 'fork-native', provider: 'pi', taskId, chatId: crypto.randomUUID(), newChatId: crypto.randomUUID(), sessionId, newSessionId });
process.env.HOME = oldHome;
assert(fork.ok, fork.error);
const child = spawn('pi', ['--mode', 'rpc', '--provider', 'fork_test', '--model', 'fork-test', '--session', path.join(sessions, newSessionId + '.jsonl'), '--no-extensions', '--no-skills', '--no-prompt-templates'], { cwd: root, env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: nativeHome }, stdio: ['pipe', 'pipe', 'pipe'] });
let output = '', errors = '';
child.stdout.on('data', c => output += c);
child.stderr.on('data', c => errors += c);
const rl = createInterface({ input: child.stdout });
const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
let settled = false;
rl.on('line', line => { try {
    const row = JSON.parse(line);
    if (row.type === 'agent_settled') {
        settled = true;
        child.kill('SIGTERM');
    }
}
catch { } });
child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'continue the fork' }) + '\n');
try {
    await new Promise(r => child.on('exit', r));
    assert(settled, errors || output);
    assert(bodies.some(b => b.includes('native Pi current request')));
    assert(bodies.some(b => b.includes('Tool result unavailable at the fork snapshot boundary')));
    assert(output.includes('native Pi fork continuation OK'));
    console.log(JSON.stringify({ provider: 'pi', resumed: true, continued: true, includesCurrent: true, toolNotReplayed: true }));
}
catch (e) {
    console.error(e.message);
    process.exitCode = 1;
}
finally {
    clearTimeout(timer);
    rl.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
}
