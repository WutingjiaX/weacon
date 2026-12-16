import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../module/tasks/chat-preference-lock.ts',import.meta.url),'utf8');
const compiled = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const {withChatPreferenceLock} = await import('data:text/javascript;base64,'+Buffer.from(compiled).toString('base64'));

test('queued dispatch waits for a pending preference save and sees the new selection', async () => {
  let release;
  let model = 'old';
  const saving = withChatPreferenceLock('same-chat',async()=>{
    await new Promise(resolve=>{release=resolve;});
    model='new';
  });
  let dispatched = false;
  const dispatch = withChatPreferenceLock('same-chat',async()=>{
    dispatched=true;
    assert.equal(model,'new');
  });
  await Promise.resolve();
  assert.equal(dispatched,false);
  release();
  await Promise.all([saving,dispatch]);
  assert.equal(dispatched,true);
});

test('preference errors release the queue and other chats never wait on this chat', async () => {
  let release;
  const blocked = withChatPreferenceLock('blocked-chat',async()=>new Promise(resolve=>{release=resolve;}));
  assert.equal(await withChatPreferenceLock('independent-chat',async()=>42),42);
  release();
  await blocked;
  await assert.rejects(withChatPreferenceLock('failed-chat',async()=>{throw new Error('save failed');}),/save failed/);
  assert.equal(await withChatPreferenceLock('failed-chat',async()=> 'dispatched'),'dispatched');
});
