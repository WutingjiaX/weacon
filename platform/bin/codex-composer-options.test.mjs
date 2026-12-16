import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

test('Codex composer metadata is cached by chat and session, not shared across threads', async () => {
  const chats = new Map([
    ['a', {provider:'codex',chat_id:'a',session_id:'thread-a',task_id:'task',owner_sso_id:'owner'}],
    ['b', {provider:'codex',chat_id:'b',session_id:'thread-b',task_id:'task',owner_sso_id:'owner'}],
  ]);
  const calls = [];
  const modules = {
    'server-only': {},
    '../agents/registry': {dispatchAction:async (_agent, action) => {
      calls.push(action.payload);
      return {ok:true,body:{ok:true,result:{models:[],skills:[],currentModel:action.payload.sessionId,currentEffort:'high'}}};
    }},
    './registry': {
      getChatForOperator:async (_owner, id)=>chats.get(id),
      getTaskForChatOwner:async ()=>({agent_id:'agent',task_id:'task',repos:[]}),
    },
    './providers': {isAppServerProvider:()=>true,providerAction:()=> 'task-chat-send-codex'},
  };
  const source = fs.readFileSync(new URL('../module/tasks/app-server.ts', import.meta.url),'utf8');
  const compiled = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports = {};
  new Function('exports','require',compiled)(exports,(name)=> {
    assert.ok(Object.hasOwn(modules,name),'unexpected dependency '+name);
    return modules[name];
  });
  const query = exports.queryAppServerOptions;
  assert.equal((await query('owner','a')).currentModel,'thread-a');
  assert.equal((await query('owner','b')).currentModel,'thread-b');
  assert.equal((await query('owner','a')).currentEffort,'high');
  assert.equal(calls.length,2);
  chats.get('a').session_id = 'thread-a-new';
  assert.equal((await query('owner','a')).currentModel,'thread-a-new');
  assert.equal(calls.length,3);
  assert.equal(calls[2].sessionId,'thread-a-new');
});
