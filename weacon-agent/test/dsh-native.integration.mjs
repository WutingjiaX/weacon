// Explicit runtime path; never uses the user's model credentials or a paid endpoint.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

if (!process.argv[2]) throw new Error('Pass an isolated DSH runtime directory');
const root = path.resolve(process.argv[2]);
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-dsh-native-'));
const cwd = path.join(fixture, 'worktree');
const home = path.join(fixture, 'dsh-home');
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(cwd, 'input.txt'), 'fixture');
let requests = 0;
let scenario = 'text';
let issued = false;
let expectedIdentity;
const interactions = [];
const brokerCalls = [];
const terminalCallbacks = [];
const modeCallbacks = [];
const weaconIds = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (req.url === '/api/callback') {
    if (body.type === 'collaboration-mode-changed') modeCallbacks.push(body);
    if (body.type === 'interaction-request' && scenario === 'plan-exit') {
      const { taskChatSendDsh } = await import('../dist/actions/dsh-chat.js');
      const p = body.payload;
      const answers = Object.fromEntries(p.interaction.questions.map(question => [question.answerKey, question.options[0].label]));
      assert.equal((await taskChatSendDsh({ operation:'answer-interaction', taskId:p.taskId, chatId:p.chatId,
        sessionId:p.sessionId, requestId:p.interaction.requestId, answers })).ok, true);
    }
    if (['chat-done','chat-failed'].includes(body.type)) {
      const {listActiveDshChatIds}=await import('../dist/actions/dsh-chat.js');
      assert.ok(!listActiveDshChatIds().includes(body.payload.chatId),'terminal cannot race the next FIFO turn');
      terminalCallbacks.push(body);
    }
    res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');return;
  }
  if (req.url === '/internal/subagents') {
    const { resolveTaskContext } = await import('../dist/task-context.js');
    const token = String(req.headers.authorization).slice('Bearer '.length);
    const scope = resolveTaskContext(token);
    assert.ok(scope?.chatId); assert.equal(scope.provider, 'dsh');
    assert.equal(scope.subagentPermissions.fullAccess, false);
    brokerCalls.push({ token, body });
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({ok:true,subagentId:'fixture-background-child'})); return;
  }
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(body.model, 'fixture-model');
  assert.equal(req.headers.authorization, 'Bearer fixture-key');
  assert.equal(body.dsh_session_log, undefined);
  assert.match(JSON.stringify(body.messages), /Literal \{\{do_not_interpolate\}\} Weacon context/);
  if (expectedIdentity) {
    const system = JSON.stringify(body.messages.filter(message => message.role === 'system' || message.role === 'developer'));
    assert.ok(system.includes(expectedIdentity), `missing ${expectedIdentity}; native roles: ${body.messages.map(message => message.role).join(',')}`);
    assert.equal((system.match(/<weacon-turn-context /g) ?? []).length, 1);
    for (const identity of ['alice@example.test', 'bob@example.test']) {
      if (identity !== expectedIdentity) assert.ok(!system.includes(identity), 'prior actor must not remain in model system context');
    }
  }
  if (scenario === 'mcp') assert.match(JSON.stringify(body.messages), /WEACON_DSH_SKILL_FIXTURE/, 'selected native skill must reach model input');
  for (const id of weaconIds) assert.ok(!JSON.stringify(body.messages).includes(id), 'display identity must not enter model context');
  requests++;
  if (scenario === 'slow-compact') {
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 31_000);
      res.once('close', () => { clearTimeout(timer); resolve(); });
    });
    if (res.destroyed) return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'fixture-response', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  if (!issued && !['text', 'slow-compact'].includes(scenario)) {
    issued = true;
    const name = scenario === 'plan-exit' ? 'exit_plan_mode' : scenario === 'mcp' ? body.tools.find(tool => tool.function.name.endsWith('__dispatch_subagent'))?.function.name : scenario === 'question' ? 'ask_user_question' : scenario === 'approval' ? 'fixture_approval' : 'bash';
    assert.ok(body.tools.some(tool => tool.function.name === name));
    const args = scenario === 'plan-exit' ? { plan: '# Fixture plan\nInspect local fixtures.' } : scenario === 'mcp' ? {prompt:'inspect the fixture only',provider:'dsh'} : scenario === 'question' ? { questions: [{ id: 'q1', question: 'Choose fixture value', options: [{ label: 'Yes' }, { label: 'No' }] }] }
      : scenario === 'approval' ? {} : { description: 'Run a fixture command', command: scenario === 'sleep' ? `printf '%s' \"$$\" > ${cwd}/sleep.pid; sleep 60` : 'printf fixture-tool' };
    send({ role: 'assistant', tool_calls: [{ index: 0, id: `call-${scenario}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    send({}, 'tool_calls');
  } else {
    send({ role: 'assistant', content: 'native fixture answer' });
    send({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const patch = path.join(fixture, 'patch.json');
const controlSocket = path.join(fixture, 'control.sock');
const plugin = path.join(fixture, 'fixture-plugin.mjs');
fs.writeFileSync(plugin, `
export const inject = ['tools', 'approval'];
export function apply(ctx) {
  ctx.tools.register({name:'fixture_approval',description:'Test a one-operation approval',parameters:{type:'object',properties:{}},
    output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    execute:async(_args,exec)=>await ctx.approval.request({agent:exec.agent,toolName:'fixture_approval',callId:exec.callId,reason:'fixture approval',signal:exec.signal})});
}
`);
fs.writeFileSync(patch, JSON.stringify([
  { insert: [{ id: 'fixture-tool', name: plugin, inject: ['tools', 'approval'] }] },
  { insert: [{ id: 'weacon-control', name: path.resolve(import.meta.dirname, '../dist/dsh/native-plugin.js'), inject: ['agents', 'permissionPresets', 'planMode', 'commands'], config: { socketPath: controlSocket, sessionId: 'fixture-session' } }] },
  { id: 'llm-pi-ai', config: { providers: { fixture: { api: 'openai-completions', apiKeyEnv: 'FIXTURE_API_KEY', baseURL: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: 'fixture-model', input: ['text', 'image'], reasoningEfforts:{high:'high'}, contextWindow: 32768, maxTokens: 2048 }] } } } },
  ...['schedule', 'tool-schedule', 'tool-plugin-manager', 'session-log-deepseek', 'session-telemetry-otel'].map(id => ({ id, disabled: true })),
  { id: 'session-persistence-jsonl', config: { root: path.join(home, 'sessions'), compression: 'none' } },
  { id: 'sdk-jsonrpc-server', config: { maxTokensAsSuccess: false } },
  { id: 'system-prompt', config: { personaSuffix: 'Fixture test. Do not use network or tools. Answer briefly.' } },
]));
const defaults = { operation: 'turn', home, cwd, sessionId: 'fixture-session', resume: false, patch, provider: 'fixture', model: 'fixture-model',
  content: [{ type: 'text', text: 'Say native fixture answer.' }], permission: 'danger-full-access', plan: false, controlSocket };
async function run(input) {
  const rows = JSON.parse(fs.readFileSync(patch, 'utf8'));
  const control = rows.find(row => row.insert?.some(entry => entry.id === 'weacon-control')).insert.find(entry => entry.id === 'weacon-control');
  control.config.runtimeRoot = root;
  control.config.clientMessageId = randomUUID();
  weaconIds.push(control.config.clientMessageId);
  control.config.systemPrompt = 'Literal {{do_not_interpolate}} Weacon context.';
  fs.writeFileSync(patch, JSON.stringify(rows));
  const events = [];
  const worker = spawn(path.join(root, 'node_modules/node/bin/node'), [path.resolve(import.meta.dirname, '../dist/dsh/worker.js'), root], {
    env: { PATH: process.env.PATH, HOME: fixture, FIXTURE_API_KEY: 'fixture-key' }, cwd, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let result, failure, stderr = '';
  worker.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-6000); });
  worker.on('message', message => {
    if (message.type === 'result') result = message.payload;
    if (message.type === 'error') failure = message.payload.error;
    if (message.type === 'interaction') {
      interactions.push(message.payload);
      worker.send({ type: 'answer', requestId: message.payload.requestId, answer: message.payload.kind === 'approval'
        ? { outcome: 'rejected' } : { answers: message.payload.questions.map(question => ({ id: question.id, selected: [question.options[0].label] })) } });
    }
    events.push(message);
  });
  worker.send({ type: 'start', payload: input });
  const timeout = setTimeout(() => worker.kill('SIGKILL'), 40000);
  const [code] = await once(worker, 'close');
  clearTimeout(timeout);
  assert.equal(code, 0, `${failure || 'worker failed'}\n${stderr}`);
  assert.ok(result, JSON.stringify(events));
  return { result, events };
}
try {
  await run({ ...defaults, operation: 'credentials', updates: { FIXTURE_API_KEY: 'fixture-key' } });
  assert.equal(fs.statSync(path.join(home, '.credentials.yaml')).mode & 0o777, 0o600);
  const first = await run(defaults);
  assert.equal(first.result.reason.kind, 'completed');
  assert.equal(first.result.answer, 'native fixture answer');
  assert.ok(first.events.some(x => x.type === 'accepted'));
  await run({ ...defaults, resume: true, content: [{ type: 'text', text: 'Continue.' }] });
  for (const next of ['tool', 'question', 'approval']) {
    scenario = next; issued = false;
    const turn = await run({ ...defaults, resume: true, permission: next === 'approval' ? 'workspace-write' : 'danger-full-access' });
    assert.equal(turn.result.reason.kind, 'completed');
    assert.ok(turn.events.some(event => event.type === 'event' && event.payload.type === 'tool/result'));
  }
  assert.ok(interactions.some(item => item.kind === 'question'));
  assert.ok(interactions.some(item => item.kind === 'approval'));
  scenario = 'text';
  function pngChunk(name, bytes) {
    const type = Buffer.from(name), body = Buffer.concat([type, bytes]);
    let crc = 0xffffffff;
    for (const byte of body) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4); length.writeUInt32BE(bytes.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, body, checksum]);
  }
  const ihdr = Buffer.from([0,0,0,1, 0,0,0,1, 8,6,0,0,0]);
  const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(Buffer.from([0,255,0,0,255]))), pngChunk('IEND', Buffer.alloc(0))]);
  await run({ ...defaults, resume: true, content: [{type:'text',text:'Read fixture image'}, {type:'image',data:png.toString('base64'),mimeType:'image/png'}] });
  await run({ ...defaults, resume: true, effort:'high' });
  await run({ ...defaults, resume: true, effort:'' });
  const beforeRead = requests;
  const history = await run({ ...defaults, operation: 'history' });
  assert.equal(requests, beforeRead);
  assert.equal(history.result.events.filter(e => e.type === 'user/message' && e.data.source.kind === 'user').length, 8);
  assert.equal(history.result.events.filter(e => e.type === 'assistant/message').length, 11);
  const mappings = history.result.events.filter(e => e.type === 'plugin:weacon/message-attribution');
  assert.equal(mappings.length, 8);
  assert.equal(new Set(mappings.map(e => e.data.messageId)).size, 8);
  const humans = history.result.events.filter(e => e.type === 'user/message' && e.data.source.kind === 'user');
  assert.deepEqual(mappings.map(e => e.data.nativeMessageId), humans.map(e => e.data.id));
  const choices = history.result.events.filter(event=>event.type==='model/selection');
  assert.ok(choices.some(event=>event.data.reasoningEffort==='high'));
  assert.equal(choices.at(-1).data.reasoningEffort,undefined,'explicit default must clear resumed effort');
  assert.equal(new Set(interactions.map(item=>item.requestId)).size,interactions.length);
  const bundle = path.join(fixture, 'native.dsh.jsonl');
  await run({ ...defaults, operation: 'export', output: bundle });
  const { unpackDshBundle } = await import('../dist/dsh/bundle.js');
  const decoded = await unpackDshBundle(bundle, path.join(fixture, 'decoded'));
  const decodedIndex = JSON.parse(fs.readFileSync(decoded.indexPath, 'utf8'));
  assert.ok(decodedIndex.attachments.length > 0);
  assert.ok(history.result.events.some(event => event.type === 'user/message' && event.data.content.some(block => block.type === 'image')));
  assert.ok(!fs.readFileSync(bundle, 'utf8').includes('fixture-key'));
  assert.equal(requests, beforeRead);
  const decision = history.result.events.find(e => e.type === 'approval/decided');
  assert.equal(decision.data.outcome, 'rejected');
  console.log(`PASS: native SDK send/resume/tools/questions/approval rejection/read-only history; ${requests} mock requests; ${history.result.events.length} native events`);
  scenario = 'plan-exit'; issued = false;
  const plan = await run({ ...defaults, resume: true, plan: true });
  assert.ok(plan.events.some(event => event.type === 'event' && event.payload.type === 'plan/mode' && event.payload.data.active === false));
  scenario = 'text';
  const afterPlan = await run({ ...defaults, resume: true, plan: false });
  assert.ok(!afterPlan.events.some(event => event.type === 'event' && event.payload.type === 'plan/mode' && event.payload.data.active === true));
  scenario = 'slow-compact';
  const beforeCompact = Date.now();
  const compact = await run({ ...defaults, resume: true, command: '/compact' });
  assert.ok(Date.now() - beforeCompact >= 31_000);
  assert.ok(compact.events.some(event => event.type === 'command-progress'));
  assert.equal(compact.result.reason.kind, 'completed');
  console.log('PASS: approved Plan stays exited on resume; native Compact completes after a 31-second model response');
  // Exercise the actual Agent runtime manager and its process group, not just a Promise cancellation.
  const previousHome = process.env.HOME;
  process.env.HOME = fixture;
  try {
    const { DSH_RUNTIME_REVISION, DSH_VERSION } = await import('../dist/dsh/types.js');
    const runtimeRoot = path.join(fixture, '.weacon/runtime/dsh', DSH_RUNTIME_REVISION);
    fs.mkdirSync(runtimeRoot, { recursive: true });
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(runtimeRoot, 'node_modules'), 'dir');
    fs.writeFileSync(path.join(runtimeRoot, 'package.json'), '{"private":true}');
    fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(runtimeRoot, 'package-lock.json'));
    fs.writeFileSync(path.join(runtimeRoot, 'manifest.json'), JSON.stringify({ version: 1, revision: DSH_RUNTIME_REVISION,
      dshVersion: DSH_VERSION, lockSha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'package-lock.json'))).digest('hex'), root: runtimeRoot, node: path.join(runtimeRoot, 'node_modules/node/bin/node') }));
    const { launchDsh } = await import('../dist/dsh/runtime.js');
    scenario = 'sleep'; issued = false;
    let stopped = false;
    let runtime;
    runtime = launchDsh({ ...defaults, resume: true }, { PATH: process.env.PATH, HOME: fixture, FIXTURE_API_KEY: 'fixture-key' }, (type, value) => {
      if (type === 'event' && value.type === 'tool/call' && !stopped) {
        stopped = true;
        setTimeout(() => runtime.stop(), 300);
      }
    });
    const deadline = setTimeout(() => runtime.stop(), 20000);
    try { const value = await runtime.done; assert.notEqual(value.reason?.kind, 'completed'); }
    catch (error) { assert.ok(error instanceof Error); }
    finally { clearTimeout(deadline); }
    assert.equal(stopped, true);
    if (process.platform !== 'win32') {
      assert.throws(() => process.kill(-runtime.child.pid, 0), error => error.code === 'ESRCH');
      const pid = Number(fs.readFileSync(path.join(cwd, 'sleep.pid'), 'utf8'));
      assert.ok(pid > 0);
      assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
    }
    console.log('PASS: Stop interrupts native Bash and the owned process group is gone');
    scenario = 'slow-compact';
    const count = requests;
    const compactRuntime = launchDsh({ ...defaults, resume: true, command: '/compact' },
      { PATH: process.env.PATH, HOME: fixture, FIXTURE_API_KEY: 'fixture-key' });
    const enteredUntil = Date.now() + 20_000;
    while (requests === count && Date.now() < enteredUntil) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(requests > count, 'Compact must reach the model before Stop');
    compactRuntime.stop();
    await assert.rejects(compactRuntime.done);
    if (process.platform !== 'win32') assert.throws(() => process.kill(-compactRuntime.child.pid, 0), error => error.code === 'ESRCH');
    console.log('PASS: Stop cancels a slow native Compact and cleans its process group');
    const savedEnv = { ...process.env };
    try {
      for (const key of Object.keys(process.env)) if (/(KEY|TOKEN|AUTH|SECRET|BASE_URL)$/.test(key)) delete process.env[key];
      process.env.WEACON_URL = `http://127.0.0.1:${server.address().port}`;
      process.env.WEACON_AGENT_LOCAL_URL = `http://127.0.0.1:${server.address().port}`;
      const taskId = randomUUID(), chatId = randomUUID(), sessionId = randomUUID(), actionId = randomUUID();
      const taskCwd = path.join(fixture, '.weacon/tasks', taskId, 'worktree');
      fs.mkdirSync(taskCwd, {recursive:true}); fs.mkdirSync(path.join(fixture, '.dsh'), {recursive:true});
      const modelRow = JSON.parse(fs.readFileSync(patch,'utf8')).find(row=>row.id==='llm-pi-ai');
      fs.writeFileSync(path.join(fixture,'.dsh/cordis.patch.yml'),JSON.stringify([modelRow]));
      fs.writeFileSync(path.join(fixture,'.dsh/.credentials.yaml'),'version: 1\nrefs:\n  FIXTURE_API_KEY: fixture-key\n',{mode:0o600});
      const skill = path.join(fixture,'.dsh/skills/fixture-skill'); fs.mkdirSync(skill,{recursive:true});
      fs.writeFileSync(path.join(skill,'SKILL.md'),'---\nname: fixture-skill\ndescription: Local native skill integration fixture\n---\nWEACON_DSH_SKILL_FIXTURE: follow the fixture request.\n');
      const { taskChatSendDsh, listActiveDshChatIds } = await import('../dist/actions/dsh-chat.js');
      const { chatSessionTransfer, resolveChatSessionMention } = await import('../dist/actions/chat-session-transfer.js');
      const payload = {operation:'turn',taskId,chatId,sessionId,text:'Explicitly dispatch the fixture through dispatch_subagent.',messageId:actionId,
        fullAccess:false,subagentEnabled:true,mentions:[{kind:'skill',name:'fixture-skill'}],
        turnContext: {version:1,actor:{kind:'user',ssoId:'alice@example.test'}},
        requirementSystemPrompt:'Literal {{do_not_interpolate}} Weacon context.\n<weacon-turn-context authority="platform">alice@example.test</weacon-turn-context>'};
      expectedIdentity = 'alice@example.test';
      scenario='mcp';issued=false;weaconIds.push(actionId);
      const initialCount=requests;
      const started=await taskChatSendDsh(payload,actionId);assert.equal(started.ok,true,JSON.stringify(started));
      const duplicate=await taskChatSendDsh(payload,actionId);assert.equal(duplicate.result.duplicate,true);
      const conflict=await taskChatSendDsh({...payload,text:'different'},actionId);assert.equal(conflict.ok,false);
      const until=Date.now()+35000;
      while(listActiveDshChatIds().includes(chatId)&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,100));
      assert.ok(!listActiveDshChatIds().includes(chatId),'Agent turn must settle');
      assert.equal(requests,initialCount+2,fs.readFileSync(path.join(fixture,'.weacon/tasks',taskId,'sessions/dsh/weacon',chatId,'receipts',actionId+'.json'),'utf8'));assert.equal(brokerCalls.length,1);
      const callbackDeadline=Date.now()+5000;while(!terminalCallbacks.length&&Date.now()<callbackDeadline)await new Promise(resolve=>setTimeout(resolve,20));
      assert.equal(terminalCallbacks[0]?.type,'chat-done');
      const {resolveTaskContext}=await import('../dist/task-context.js');assert.equal(resolveTaskContext(brokerCalls[0].token),null);
      const native=await taskChatSendDsh({operation:'history',taskId,chatId,sessionId});
      assert.equal(native.ok,true,JSON.stringify(native));
      assert.equal(native.result.events.find(event=>event.type==='started').payload.messageId,actionId);
      for (const identity of ['bob@example.test', undefined]) {
        expectedIdentity = identity ?? '本轮发起人：未识别';
        scenario = 'text';
        const id = randomUUID();
        assert.equal((await taskChatSendDsh({ ...payload, mentions: [], subagentEnabled: false,
          requirementSystemPrompt: undefined, resume: true, messageId: id,
          turnContext: identity ? {version:1,actor:{kind:'user',ssoId:identity}} : undefined }, id)).ok, true);
        const end = Date.now() + 35_000;
        while (listActiveDshChatIds().includes(chatId) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 30));
        const receipt = JSON.parse(fs.readFileSync(path.join(fixture,'.weacon/tasks',taskId,'sessions/dsh/weacon',chatId,'receipts',id+'.json'),'utf8'));
        assert.equal(receipt.status, 'completed', receipt.error);
      }
      const planAction = randomUUID();
      scenario = 'plan-exit'; issued = false;
      assert.equal((await taskChatSendDsh({ ...payload, mentions:[], subagentEnabled:false, resume:true,
        requirementSystemPrompt:undefined, turnContext:undefined, messageId:planAction,
        settings:{collaborationMode:'plan',dshPlanRevision:'fixture-mode-revision'} },planAction)).ok,true);
      const planUntil = Date.now()+35_000;
      while(!terminalCallbacks.some(cb=>cb.actionId===planAction)&&Date.now()<planUntil)await new Promise(resolve=>setTimeout(resolve,30));
      const planDone = terminalCallbacks.find(cb=>cb.actionId===planAction);
      assert.equal(planDone?.type,'chat-done',JSON.stringify(planDone));
      assert.equal(planDone.payload.nativeMode,'default');
      assert.equal(planDone.payload.modeRevision,'fixture-mode-revision');
      assert.ok(modeCallbacks.some(cb=>cb.actionId===planAction&&cb.payload.mode==='default'));
      assert.ok(Number.isSafeInteger(planDone.payload.modeSeq));
      console.log('PASS: Agent Plan approval publishes shared mode callbacks and repeats the final mode before FIFO');
      const downloadId = randomUUID(), scope = {taskId,chatId,sessionId,provider:'dsh',exportId:downloadId};
      assert.equal((await chatSessionTransfer({...scope,operation:'download-init'})).ok,true);
      let download;
      do { await new Promise(resolve=>setTimeout(resolve,30)); download=await chatSessionTransfer({...scope,operation:'download-status'}); }
      while(download.result?.status==='preparing');
      assert.equal(download.result?.status,'ready',JSON.stringify(download));
      assert.equal(fs.existsSync(path.join(fixture,'.weacon/tmp/chat-session',chatId,'export/session.jsonl')),false,'public download must not leave a second bundle');
      assert.equal((await chatSessionTransfer({...scope,operation:'download-cleanup'})).ok,true);
      assert.equal(fs.existsSync(path.join(fixture,'.weacon/tmp/session-downloads',downloadId)),false);
      console.log('PASS: real Agent replaces Alice with Bob and then unknown; native download uses only its managed export directory');
      const exported=await chatSessionTransfer({operation:'export-init',taskId,chatId,sessionId,provider:'dsh'});
      assert.equal(exported.ok,true,JSON.stringify(exported));assert.equal(exported.result.format,'dsh-bundle-v1');
      const bytes=[];let offset=0;
      while(offset<exported.result.byteSize){const block=await chatSessionTransfer({operation:'export-read',chatId,offset,length:512*1024});assert.equal(block.ok,true);const part=Buffer.from(block.result.dataBase64,'base64');bytes.push(part);offset+=part.length;}
      assert.equal((await chatSessionTransfer({operation:'delete-native',taskId,chatId,sessionId,provider:'dsh'})).ok,true);
      assert.equal(fs.existsSync(path.join(fixture,'.weacon/tmp/chat-session',chatId,'export/session.jsonl')),false,'delete-native cleans its provably owned old export');
      const consumer=fs.mkdtempSync(path.join(os.tmpdir(),'weacon-dsh-consumer-'));process.env.HOME=consumer;
      const transferId=randomUUID();
      const uploaded=await chatSessionTransfer({operation:'upload-init',chatId:transferId,provider:'dsh',format:'dsh-bundle-v1',byteSize:exported.result.byteSize,sha256:exported.result.sha256});assert.equal(uploaded.ok,true,JSON.stringify(uploaded));
      offset=0;for(const block of bytes){const written=await chatSessionTransfer({operation:'upload-chunk',chatId:transferId,offset,dataBase64:block.toString('base64')});assert.equal(written.ok,true);offset+=block.length;}
      assert.equal((await chatSessionTransfer({operation:'upload-complete',chatId:transferId})).ok,true);
      const snapshot=resolveChatSessionMention({kind:'chat',chatId:transferId,taskId,sessionId,provider:'dsh',source:'downloaded'});
      const decoded=await unpackDshBundle(snapshot,path.join(consumer,'decoded'));assert.ok(fs.existsSync(decoded.indexPath));
      const {dshInstalled}=await import('../dist/dsh/runtime.js');assert.equal(dshInstalled(),false,'read-only consumer needs no runtime or model key');
      console.log('PASS: Agent action deduplication/history identity/scoped MCP/revocation and complete cross-device read-only transfer');
    } finally {for(const key of Object.keys(process.env))if(!(key in savedEnv))delete process.env[key];Object.assign(process.env,savedEnv);}

  } finally { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; }
} finally {
  server.close();
  // Keep failed artifacts for inspection; no credentials other than the local fixture key.
  console.log(`Fixture artifacts: ${fixture}`);
}
