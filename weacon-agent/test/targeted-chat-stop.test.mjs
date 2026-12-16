import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import ts from 'typescript';

test('Codex stop rejects old action/run identities and freezes the native interrupt target', async () => {
  const source = fs.readFileSync(new URL('../src/actions/tasks.ts', import.meta.url), 'utf8');
  const start = source.indexOf("if (command === 'stop') {", source.indexOf('async function runCodexAppServerInteraction'));
  const end = source.indexOf("if (command !== 'compact' && command !== 'review')", start);
  const body = `async function stop(payload, appServer, chatId, sessionId) {
    const command='stop', type='task-chat-send-codex'; ${source.slice(start, end)} }`;
  const actions = new Map([['chat', 'action-B']]), active = new Set(['chat']), pending = new Set();
  const runId = native => native ? `generation:${native}` : null;
  const stop = new Function('steeringRunId','activeCodexActionIds','activeCodexAppServerChats','pendingCodexStops',
    ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + '; return stop;')(runId, actions, active, pending);
  let native = 'turn-B';
  const requests = [];
  const server = { activeTurnId: () => native, request: async (method, params) => {
    native = 'turn-C'; requests.push({ method, params }); return {};
  } };
  for (const payload of [{ expectedActionId: 'action-A' }, { expectedRunId: 'old-generation:turn-B' }]) {
    assert.equal((await stop(payload, server, 'chat', 'thread')).result.reason, 'run-changed');
    assert.equal(requests.length, 0);
  }
  assert.equal((await stop({ expectedActionId: 'action-B', expectedRunId: runId(native) }, server, 'chat', 'thread')).result.interrupted, true);
  assert.deepEqual(requests, [{ method: 'turn/interrupt', params: { threadId: 'thread', turnId: 'turn-B' } }]);
  native = undefined;
  assert.equal((await stop({ expectedActionId: 'action-A' }, server, 'chat', 'thread')).result.interrupted, false);
  assert.equal(pending.size, 0);
  assert.equal((await stop({ expectedActionId: 'action-B' }, server, 'chat', 'thread')).result.pending, true);
  assert.equal(pending.has('chat'), true);
});

test('old Claude card cannot stop a later run of the same native session', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-targeted-stop-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.weacon/tasks/22222222-2222-4222-8222-222222222222/worktree'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}\nif(process.argv.includes('--help')) { console.log('--replay-user-messages --append-system-prompt'); process.exit(0); } process.stdin.resume(); setInterval(()=>{},1000);\n`, { mode: 0o755 });
  const script = `
    import assert from 'node:assert/strict';
    import { taskChatSend, listActiveChatIds } from ${JSON.stringify(new URL('../dist/actions/tasks.js', import.meta.url).href)};
    import { configureWsCallbackTransport } from ${JSON.stringify(new URL('../dist/callback.js', import.meta.url).href)};
    configureWsCallbackTransport(async () => true);
    const payload = {taskId:'22222222-2222-4222-8222-222222222222',chatId:'33333333-3333-4333-8333-333333333333',sessionId:'11111111-1111-4111-8111-111111111111',text:'hi'};
    const wait = async predicate => { const until=Date.now()+5000; while(!predicate()) { if(Date.now()>until)throw new Error('timeout'); await new Promise(r=>setTimeout(r,10)); } };
    const start = await taskChatSend(payload,'first-action'); assert.equal(start.ok,true,JSON.stringify(start));
    await new Promise(r=>setTimeout(r,50));
    const first = (await taskChatSend({...payload,operation:'interaction-state'})).result.turnControl;
    assert.equal(first.version,1); assert.equal(first.actionId,'first-action');
    assert.equal((await taskChatSend({...payload,operation:'command',command:'stop',expectedActionId:'other'})).result.interrupted,false);
    assert.equal(listActiveChatIds().includes(payload.chatId),true);
    assert.equal((await taskChatSend({...payload,operation:'command',command:'stop',expectedActionId:first.actionId,expectedRunId:first.runId})).result.interrupted,true);
    await wait(()=>!listActiveChatIds().includes(payload.chatId));
    assert.equal((await taskChatSend(payload,'second-action')).ok,true);
    await new Promise(r=>setTimeout(r,50));
    assert.equal((await taskChatSend({...payload,operation:'command',command:'stop',expectedActionId:first.actionId,expectedRunId:first.runId})).result.interrupted,false);
    assert.equal(listActiveChatIds().includes(payload.chatId),true);
    assert.equal((await taskChatSend({...payload,operation:'command',command:'stop'})).result.interrupted,true);
    await wait(()=>!listActiveChatIds().includes(payload.chatId));
    console.log('PASSED');
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, HOME: home, PATH: bin, WEACON_URL: 'http://fixture.invalid',
      WEACON_CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') }, timeout: 15_000,
  });
  assert.match(stdout, /PASSED/);
});
