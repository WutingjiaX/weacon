import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAction } from '../dist/actions/index.js';
import { readTemporaryChat, temporaryChatRoot } from '../dist/actions/temporary-chat.js';

async function until(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
function setup(t, mode) {
  const original = { HOME: process.env.HOME, PATH: process.env.PATH, WEACON_URL: process.env.WEACON_URL };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-pi-retired-options-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  process.env.HOME = home; process.env.PATH = `${bin}:${original.PATH}`; delete process.env.WEACON_URL;
  t.after(() => {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const marker = path.join(home, 'started'); const gate = path.join(home, 'release'); const ended = path.join(home, 'ended');
  const source = `#!${process.execPath}
const fs=require('node:fs'),readline=require('node:readline');
process.on('SIGTERM',()=>{});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line); fs.writeFileSync(${JSON.stringify(marker)}, 'ready');
 if(${JSON.stringify(mode)}==='late-close') console.log(JSON.stringify({type:'response',id:m.id,success:true,data:{commands:[]}}));
});
setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){fs.writeFileSync(${JSON.stringify(ended)},'done');process.exit(0);}},5);
`;
  fs.writeFileSync(path.join(bin, 'pi'), source, { mode: 0o700 });
  const taskId = 'pi-options-reset-task'; const mainChatId = 'pi-main-chat';
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
  const payload = { taskId, chatId: 'pi-options-old', provider: 'pi', requestId: 'pi-options-reset-1', temporaryChat: { mainChatId, generation: 1 } };
  const reset = (next) => runAction({ type: 'chat-session-transfer', payload: { ...next, operation: 'reset-temporary' } });
  const replacement = { ...payload, chatId: 'pi-options-new', requestId: 'pi-options-reset-2', previousChatId: payload.chatId,
    previousGeneration: 1, temporaryChat: { mainChatId, generation: 2 } };
  return { taskId, mainChatId, payload, replacement, reset, marker, gate, ended };
}

for (const mode of ['close', 'timeout', 'late-close']) {
  test(`Pi temporary options ${mode} does not throw from retired-scope event callbacks`, { timeout: 15000 }, async (t) => {
    const { taskId, mainChatId, payload, replacement, reset, marker, gate, ended } = setup(t, mode);
    assert.equal((await reset(payload)).ok, true);
    const options = runAction({ type: 'task-chat-send-pi', payload: { ...payload, operation: 'options' } });
    await until(() => fs.existsSync(marker), 'Pi options child did not start');
    if (mode === 'late-close') assert.equal((await options).ok, true);
    const resetting = reset(replacement);
    await until(() => readTemporaryChat(taskId, mainChatId)?.generation === 2, 'reset never fenced the old scope');
    if (mode === 'close') fs.writeFileSync(gate, 'release');
    const result = await options; assert.equal(result.ok, true, result.error); assert.deepEqual(result.result.skills, []);
    const resetResult = await resetting; assert.equal(resetResult.ok, true, resetResult.error);
    if (mode !== 'timeout') {
      fs.writeFileSync(gate, 'release'); await until(() => fs.existsSync(ended), 'Pi child did not close');
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(readTemporaryChat(taskId, mainChatId).chatId, replacement.chatId);
    assert.equal(fs.existsSync(path.join(temporaryChatRoot(taskId, mainChatId), 'current')), false);
  });
}
