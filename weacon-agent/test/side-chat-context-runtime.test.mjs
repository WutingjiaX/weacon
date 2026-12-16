import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sideChatPrompt } from './side-chat-prompt-fixture.mjs';
import { runAction } from '../dist/actions/index.js';
import { listActiveChatIds } from '../dist/actions/tasks.js';
import { listActiveTraexChatIds } from '../dist/actions/traex-chat.js';
import { shutdownAllCodexAppServers } from '../dist/codex-app-server.js';
import { shutdownAllTraexAppServers } from '../dist/traex-app-server.js';

const waitIdle = async (id) => {
  const deadline = Date.now() + 5000;
  while ([...listActiveChatIds(), ...listActiveTraexChatIds()].includes(id)) {
    if (Date.now() > deadline) throw new Error('fake Provider did not finish');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

for (const provider of ['codex', 'traex']) for (const legacy of [false, true]) {
  test(`${provider} ${legacy ? 'old' : 'modern'} CLI receives side context on native first turn and actorless resume`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `weacon-side-native-${provider}-`));
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH, WEACON_URL: process.env.WEACON_URL, WEACON_AGENT_LOCAL_URL: process.env.WEACON_AGENT_LOCAL_URL, CODEX_HOME: process.env.CODEX_HOME, TRAE_HOME: process.env.TRAE_HOME, WEACON_TEST_PROVIDER_LOG: process.env.WEACON_TEST_PROVIDER_LOG };
    process.env.HOME = root; process.env.PATH = `${root}${path.delimiter}${saved.PATH}`; delete process.env.WEACON_URL; delete process.env.CODEX_HOME; delete process.env.TRAE_HOME;
    process.env.WEACON_AGENT_LOCAL_URL = 'http://127.0.0.1:1';
    const log = path.join(root, 'native.jsonl'); process.env.WEACON_TEST_PROVIDER_LOG = log;
    t.after(async () => {
      await shutdownAllCodexAppServers(); await shutdownAllTraexAppServers();
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      fs.rmSync(root, { recursive: true, force: true });
    });
    const taskId = `side-${provider}-${legacy ? 'old' : 'modern'}`; const chatId = 'side-chat'; const mainChatId = 'main-chat';
    const task = path.join(root, '.weacon/tasks', taskId); fs.mkdirSync(path.join(task, 'worktree'), { recursive: true });
    const native = path.join(task, 'sessions', provider, ...(provider === 'traex' ? ['cli'] : []), 'sessions/2026/11/20/rollout-parent-native.jsonl');
    fs.mkdirSync(path.dirname(native), { recursive: true }); fs.writeFileSync(native, 'MAIN_HISTORY_SECRET');
    fs.writeFileSync(path.join(root, provider), `#!${process.execPath}
const fs=require('node:fs'),rl=require('node:readline');
if(process.argv.includes('--help')){console.log('app-server');process.exit(0);}
let n=0; const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
rl.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line); if(m.id===undefined)return;
 fs.appendFileSync(process.env.WEACON_TEST_PROVIDER_LOG,JSON.stringify(m)+'\\n');
 if(m.method==='thread/inject_items' && ${legacy}){send({id:m.id,error:{code:-32601,message:'method not found'}});return;}
 let result={};
 if(['thread/start','thread/resume'].includes(m.method))result={thread:{id:'native-side'},model:'fake-model'};
 if(['hooks/list','skills/list'].includes(m.method))result={data:[]};
 if(m.method==='model/list')result={data:[
  {model:'fake-model',modelProviderId:'first-provider',isDefault:true},
  {model:'switched-model',modelProviderId:'other-provider'},
 ]};
 if(m.method==='thread/unsubscribe')result={status:'unsubscribed'};
 if(m.method==='turn/start'){
  const id='turn-'+(++n);result={turn:{id}};
  setTimeout(()=>{send({method:'turn/started',params:{threadId:'native-side',turn:{id}}});send({method:'turn/completed',params:{threadId:'native-side',turn:{id,status:'completed'}}});},10);
 }
 send({id:m.id,result});
});
`, { mode: 0o700 });
    const payload = { taskId, chatId, provider, requestId: `reset-${provider}`, temporaryChat: { generation: 1, mainChatId, mainSessionId: 'parent-native', systemPrompt: sideChatPrompt() } };
    const reset = await runAction({ type: 'chat-session-transfer', payload: { ...payload, operation: 'reset-temporary' } }); assert.equal(reset.ok, true, reset.error);
    const type = `task-chat-send-${provider}`;
    const first = await runAction({ type, payload: { ...payload, text: 'first request', settings: { model: 'fake-model' } } });
    assert.equal(first.ok, true, first.error); await waitIdle(chatId);
    for (let i = 0; i < 2; i++) {
      const settings = provider === 'traex' ? { model: 'switched-model', modelProviderId: 'other-provider' } : { model: 'fake-model' };
      const next = await runAction({ type, payload: { ...payload, temporaryChat: { ...payload.temporaryChat, systemPrompt: sideChatPrompt(`v${i + 2}`) }, sessionId: 'native-side', resume: true, text: `resume request ${i}`, settings } });
      assert.equal(next.ok, true, next.error); await waitIdle(chatId);
    }
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    const firstPrompt = calls.find(call => call.method === 'thread/start').params.developerInstructions;
    assert.match(firstPrompt, /platform-v1/); assert.match(firstPrompt, /这是主对话旁的一个侧边对话/); assert.ok(firstPrompt.includes(native)); assert.doesNotMatch(firstPrompt, /MAIN_HISTORY_SECRET/);
    const injections = calls.filter(call => call.method === 'thread/inject_items');
    assert.equal(injections.length, legacy ? 1 : 2);
    for (const [index, call] of injections.entries()) { assert.equal(call.params.items[0].role, 'developer'); assert.ok(call.params.items[0].content[0].text.includes(native)); assert.ok(call.params.items[0].content[0].text.includes(`platform-v${index + 2}`)); }
    const turns = calls.filter(call => call.method === 'turn/start'); assert.equal(turns.length, 3);
    if (provider === 'traex') {
      assert.equal(calls.find(call => call.method === 'thread/start').params.modelProvider, 'first-provider');
      assert.deepEqual(turns.map(({ params }) => [params.threadId, params.modelProvider]), [
        ['native-side', 'first-provider'], ['native-side', 'other-provider'], ['native-side', 'other-provider'],
      ]);
    }
    assert.equal(turns[0].params.input[0].text, 'first request');
    for (let i = 1; i < turns.length; i++) {
      const text = turns[i].params.input[0].text;
      if (legacy) { assert.match(text, /<system-context>\n<weacon-side-chat-context>/); assert.ok(text.includes(native)); assert.ok(text.includes(`platform-v${i + 1}`)); assert.doesNotMatch(text, /platform-v1/); assert.ok(text.endsWith(`resume request ${i - 1}`)); }
      else assert.equal(text, `resume request ${i - 1}`);
      assert.doesNotMatch(text, /MAIN_HISTORY_SECRET/);
    }
  });
}
