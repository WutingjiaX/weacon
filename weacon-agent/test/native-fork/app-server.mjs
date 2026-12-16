import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import http from 'node:http';
import assert from 'node:assert/strict';
import { chatSessionTransfer } from '../../dist/actions/chat-session-transfer.js';
const provider = process.argv[2] ?? 'codex';
assert(['codex', 'traex'].includes(provider));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-fork-native-'));
const home = path.join(root, 'home');
fs.mkdirSync(home);
const globals = ['CODEX_HOME', 'TRAE_HOME'];
for (const name of globals)
    delete process.env[name];
const codexHome = path.join(home, '.weacon/tasks/task-native-fork/sessions', provider);
fs.mkdirSync(codexHome, { recursive: true });
let requestCount = 0;
const held = [];
const bodies = [];
const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req)
        chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    bodies.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type, payload) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n');
    send('response.created', { response: { id: 'response-' + (++requestCount), status: 'in_progress', output: [] } });
    if (!body.includes('continue the fork')) {
        held.push(res);
        return;
    }
    send('response.output_item.added', { output_index: 0, item: { type: 'message', id: 'answer', role: 'assistant', status: 'in_progress', content: [] } });
    send('response.output_text.delta', { item_id: 'answer', output_index: 0, content_index: 0, delta: 'native fork continuation OK' });
    send('response.output_item.done', { output_index: 0, item: { type: 'message', id: 'answer', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'native fork continuation OK' }] } });
    send('response.completed', { response: { id: 'response-' + requestCount, status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const configFile = provider === 'codex' ? 'config.toml' : 'traecli.toml';
fs.writeFileSync(path.join(codexHome, configFile), `model="gpt-5.4"\nmodel_provider="fork_test"\n[model_providers.fork_test]\nname="ForkTest"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nrequest_max_retries=0\nstream_max_retries=0\n`);
const globalHome = path.join(home, provider === 'codex' ? '.codex' : '.trae');
fs.mkdirSync(globalHome, { recursive: true });
fs.copyFileSync(path.join(codexHome, configFile), path.join(globalHome, configFile));
const env = { ...process.env, HOME: home, [provider === 'codex' ? 'CODEX_HOME' : 'TRAE_HOME']: codexHome };
const child = spawn(provider, ['app-server'], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
let next = 0;
const pending = new Map();
const completed = new Map();
let stderr = '';
child.stderr.on('data', chunk => { stderr += chunk; });
const reader = createInterface({ input: child.stdout });
reader.on('line', line => { try {
    const row = JSON.parse(line);
    if (row.method === 'turn/completed') completed.set(row.params.threadId, row.params.turn);
    const p = pending.get(row.id);
    if (p) {
        pending.delete(row.id);
        row.error ? p.reject(new Error(JSON.stringify(row.error))) : p.resolve(row.result);
    }
}
catch { } });
const request = (method, params) => new Promise((resolve, reject) => { const id = ++next; const timer = setTimeout(() => reject(new Error('timeout ' + method)), 10000); pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } }); child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); });
try {
    await request('initialize', { clientInfo: { name: 'weacon_fork_test', version: '1.0' }, capabilities: { experimentalApi: true } });
    const started = await request('thread/start', { cwd: root, approvalPolicy: 'never', sandbox: 'read-only', persistExtendedHistory: true });
    const id = started.thread.id;
    const file = started.thread.path;
    await request('turn/start', { threadId: id, input: [{ type: 'text', text: 'native current request' }] });
    const deadline = Date.now() + 5000;
    while ((!held.length || !fs.existsSync(file)) && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 20));
    console.log(JSON.stringify({ stage: 'started', threadId: id, hasPath: Boolean(file), fileExists: file ? fs.existsSync(file) : false, sourceRunning: held.length > 0 }));
    if (!file)
        throw new Error('no native path');
    // Use the real native metadata and append a current unfinished turn.
    fs.appendFileSync(file, [{ type: 'response_item', timestamp: new Date().toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'native current request' }] } }, { type: 'response_item', timestamp: new Date().toISOString(), payload: { type: 'function_call', call_id: 'pending-native-tool', name: provider === 'traex' ? 'Bash' : 'exec_command', arguments: '{"cmd":"echo must-not-run"}' } }].map(row => provider === 'traex' ? { type: 'history_mutation', timestamp: row.timestamp, payload: { version: 1, commit_id: crypto.randomUUID(), turn_id: JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)).payload.turn_id, operation: 'append', items: [row.payload] } } : row).map((row, index) => ({ ...row, ordinal: JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)).ordinal + index + 1 })).map(JSON.stringify).join('\n') + '\n');
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    const newId = crypto.randomUUID();
    const fork = await chatSessionTransfer({ operation: 'fork-native', provider, taskId: 'task-native-fork', chatId: crypto.randomUUID(), newChatId: crypto.randomUUID(), sessionId: id, newSessionId: newId });
    process.env.HOME = oldHome;
    if (!fork.ok)
        throw new Error(fork.error);
    const resumed = await request('thread/resume', { threadId: newId, cwd: root, approvalPolicy: 'never', sandbox: 'read-only' });
    console.log(JSON.stringify({ stage: 'resumed', idMatches: resumed.thread.id === newId, turns: resumed.thread.turns?.length }));
    await request('turn/start', { threadId: newId, input: [{ type: 'text', text: 'continue the fork' }] });
    const doneDeadline = Date.now() + 5000;
    while (!completed.has(newId) && Date.now() < doneDeadline)
        await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(completed.get(newId)?.status, 'completed');
    const forkBody = bodies.find(body => body.includes('continue the fork'));
    assert(forkBody?.includes('Tool result unavailable at the fork snapshot boundary'));
    assert(forkBody?.includes('native current request'));
    assert(held.every(response => !response.writableEnded && !response.destroyed), 'source stream must remain running');
    console.log(JSON.stringify({ stage: 'continued', modelReceivedCurrent: forkBody?.includes('native current request'), toolNotReplayed: true }));
    const read = await request('thread/read', { threadId: newId, includeTurns: true });
    assert(JSON.stringify(read).includes('native fork continuation OK'));
    console.log(JSON.stringify({ stage: 'read', idMatches: read.thread.id === newId, turns: read.thread.turns?.length, includesCurrent: JSON.stringify(read).includes('native current request') }));
}
catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
finally {
    for (const response of held)
        response.destroy();
    server.closeAllConnections();
    server.close();
    reader.close();
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
