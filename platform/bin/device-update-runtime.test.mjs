import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const compile = name => ts.transpileModule(fs.readFileSync(new URL('../module/agents/' + name + '.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const flow = {}; new Function('exports', compile('update-flow'))(flow);
async function until(check) { for (let i=0;i<100;i++) { if(check()) return; await new Promise(r=>setTimeout(r,5)); } throw new Error('runtime did not settle'); }
function fixture(shared = {}, behavior = {}) {
  const rows = shared.rows ?? new Map(), notifications = shared.notifications ?? [], dispatches = [], intervals = [];
  const agent = shared.agent ?? { agent_id: 'machine', owner_sso_id: 'owner', status: 'online', version: '0.9.0' };
  const pending = () => [...rows.values()].find(row => !['done','failed'].includes(row.status));
  const queryOne = async (sql, values=[]) => {
    if(sql.includes('FROM weacon_agents')) return agent;
    if(sql.includes("action_type = 'restart-agent'")) return null;
    if(sql.includes('WHERE action_id = ?')) return rows.get(values[0]) ?? null;
    if (sql.includes('status IN')) return pending() ?? null;
    return pending() ?? [...rows.values()].at(-1) ?? null;
  };
  const execute = async (sql, values) => {
    if(sql.startsWith('INSERT INTO weacon_action_dispatches')) rows.set(values[0], {action_id:values[0],agent_id:values[1],status:values[2],request_payload:JSON.parse(values[3])});
    else if(sql.startsWith('UPDATE weacon_action_dispatches SET request_payload')) rows.get(values[1]).request_payload=JSON.parse(values[0]);
    else if(sql.startsWith('UPDATE weacon_action_dispatches SET status = ?')) {
      const row=rows.get(values[4]);Object.assign(row,{status:values[0],request_payload:JSON.parse(values[1]),response_body:JSON.parse(values[2]),error:values[3]});
    } else if(sql.startsWith('INSERT INTO weacon_notifications')) notifications.push(values);
    return {affectedRows:1};
  };
  const rds={executeWeacon:execute,queryOneWeaconRow:queryOne,queryWeaconRows:async(sql, values=[])=>[...rows.values()].filter(row=>!['done','failed'].includes(row.status))
    .filter(row=>!sql.includes("$.leaseUntil") || (row.request_payload.leaseUntil ?? 0) <= values[0]),withWeaconTransaction:async fn=>fn({queryOne,execute})};
  const deps={
    'server-only':{},'node:crypto':{randomUUID:()=> '11111111-1111-4111-8111-111111111111'},'../rds':rds,'./update-flow':flow,
    '../devbox/keys':{getBoundAuthForAgent:async()=> 'not-persisted-secret'},
    './registry':{getAgent:async()=>agent,dispatchAction:async(id,action,options)=>{
      dispatches.push({id,action,options});
      if(action.type==='update-agent') {
        if (action.payload.operation === 'status') return { ok: true, body: { ok: true, result: { receipt: behavior.receipt ?? null } } };
        if (behavior.lostUpdateReply) return { ok: false, status: 504, body: { error: 'response timed out' } };
        agent.version='1.2.3';return {ok:true,body:{ok:true,result:behavior.agentResult ?? {updated:true}}};
      }
      if(action.type==='aiagent-capabilities') {
        if (behavior.capabilityTransportFailure) return {ok:false,body:{error:'temporary network failure'}};
        return {ok:true,body:{ok:true,result:behavior.unsupported ? {} : {pluginReconcile:1}}};
      }
      if(action.type==='plugin-reconcile') return {ok:true,body:{ok:true,result:{results:[{provider:'codex',providerHome:'/custom/codex',status:'needs-trust'}]}}};
      return {ok:true,body:{ok:true,result:{pong:true}}};
    }},
  };
  const exports={};
  new Function('exports','require','setInterval','globalThis',compile('update'))(exports,name=>{assert.ok(name in deps,name);return deps[name];},fn=>{intervals.push(fn);return {unref(){}};},{});
  return {...exports,rows,notifications,dispatches,agent,tick:async()=>{intervals[0]();await new Promise(r=>setTimeout(r,10));}};
}
test('durable update moves through reconnect and read-only verification with one final notification', async()=>{
  const f=fixture();
  const job=await f.requestDeviceUpdate(f.agent,'1.2.3','https://fixture');
  await until(()=>f.rows.get(job.actionId).status==='reconnecting');
  assert.equal((await f.requestDeviceUpdate(f.agent,'9.9.9','https://changed')).targetVersion,'1.2.3','inflight requests retain the frozen version');
  assert.equal(f.notifications.length,0);
  await f.tick();assert.equal(f.rows.get(job.actionId).status,'updating-plugin');
  await f.tick();assert.equal(f.rows.get(job.actionId).status,'verifying');
  await f.tick();assert.equal(f.rows.get(job.actionId).status,'done');
  assert.equal(f.notifications.length,1);
  assert.equal(f.rows.get(job.actionId).response_body.outcome,'needs-action');
  const plugins=f.dispatches.filter(row=>row.action.type==='plugin-reconcile');
  assert.equal(plugins[0].action.payload.operation,'reconcile');assert.equal(plugins[1].action.payload.operation,'status');
  assert.notEqual(plugins[0].options.actionId,plugins[1].options.actionId,'verification cannot reuse a cached installation response');
  assert.ok(!JSON.stringify([...f.rows.values()]).includes('not-persisted-secret'));
  await f.tick();assert.equal(f.notifications.length,1);
});
test('owner change stops a reserved update before any plugin mutation',async()=>{
  const f=fixture();const job=await f.requestDeviceUpdate(f.agent,'1.2.3','https://fixture');
  await until(()=>f.rows.get(job.actionId).status==='reconnecting');
  f.agent.owner_sso_id='new-owner';await f.tick();
  assert.equal(f.rows.get(job.actionId).status,'failed');
  assert.equal(f.dispatches.some(row=>row.action.type==='plugin-reconcile'),false);
  assert.equal(f.notifications[0][0],'owner');
});

test('a Codex-only update waits for a new Agent instance at the same version', async () => {
  const agent = { agent_id: 'machine', owner_sso_id: 'owner', status: 'online', version: '1.2.3', instance_id: 'old' };
  const agentResult = { updated: false, restartRequired: true, codexVersion: '0.173.0' };
  const f = fixture({ agent }, { agentResult });
  const job = await f.requestDeviceUpdate(agent, agent.version, 'https://fixture');
  const row = f.rows.get(job.actionId);
  await until(() => row.status === 'reconnecting');
  await f.tick();
  assert.equal(row.status, 'reconnecting');
  assert.equal(f.dispatches.some(({ action }) => action.type === 'plugin-reconcile'), false);
  agent.instance_id = 'new';
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(row.status, 'done');
  assert.deepEqual(row.response_body.agentResult, agentResult);
});

test('a lost Update response never lets a healthy old instance advance to plugins', async () => {
  const agent = { agent_id: 'machine', owner_sso_id: 'owner', status: 'online', version: '1.2.3', instance_id: 'old' };
  const behavior = { lostUpdateReply: true };
  const f = fixture({ agent }, behavior);
  const job = await f.requestDeviceUpdate(agent, agent.version, 'https://fixture');
  const row = f.rows.get(job.actionId);
  await until(() => row.response_body?.awaitingAgentReceipt === true);
  await f.tick(); await f.tick();
  assert.equal(row.status, 'updating-agent');
  assert.equal(row.request_payload.job.agentInstanceBeforeRestart, 'old');
  assert.equal(f.dispatches.filter(({ action }) => action.payload?.targetVersion).length, 1);
  assert.equal(f.dispatches.some(({ action }) => action.type === 'ping' || action.type === 'plugin-reconcile'), false);
  behavior.receipt = { actionId: 'unrelated-engine', targetVersion: agent.version, outcome: { ok: true } };
  await f.tick();
  assert.equal(row.status, 'updating-agent');
  behavior.receipt = { actionId: `${job.actionId}-engine`, targetVersion: agent.version, outcome: { ok: false, error: 'Codex verification failed' } };
  await f.tick();
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'Codex verification failed');
  assert.equal(f.notifications.length, 1);
});

test('takeover recovers a Codex update already followed by a restart without sending it again', async () => {
  const agent = { agent_id: 'machine', owner_sso_id: 'owner', status: 'online', version: '1.2.3', instance_id: 'already-restarted' };
  const job = { actionId: 'previous-action', agentId: agent.agent_id, ownerSsoId: 'owner', stage: 'updating-agent', targetVersion: agent.version,
    createdAt: Date.now(), weaconUrl: 'https://fixture', attempt: 1, awaitingAgentReceipt: true, agentInstanceBeforeRestart: 'old' };
  const row = { action_id: job.actionId, agent_id: job.agentId, status: job.stage,
    request_payload: { unifiedUpdate: 1, job, leaseOwner: 'old-platform', leaseUntil: Date.now() - 1 } };
  const outcome = { ok: true, updated: false, restartRequired: true, sourceInstanceId: 'old', codexVersion: '0.173.0' };
  const f = fixture({ agent, rows: new Map([[job.actionId, row]]) }, {
    receipt: { actionId: `${job.actionId}-engine`, targetVersion: agent.version, outcome },
  });
  f.startDeviceUpdateRuntime();
  await until(() => row.status === 'reconnecting');
  assert.equal(row.request_payload.job.agentInstanceBeforeRestart, 'old');
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(row.status, 'done');
  assert.equal(f.dispatches.filter(({ action }) => action.type === 'update-agent').length, 1);
  assert.deepEqual(f.dispatches[0].action.payload, { operation: 'status', updateActionId: `${job.actionId}-engine` });
  assert.equal(row.response_body.agentResult.codexVersion, '0.173.0');
});


test('a fresh Platform runtime resumes the persisted phase after an expired worker lease', async () => {
  const original = fixture();
  const job = await original.requestDeviceUpdate(original.agent, '1.2.3', 'https://fixture');
  await until(() => original.rows.get(job.actionId).status === 'reconnecting');
  const row = original.rows.get(job.actionId);
  row.request_payload.leaseUntil = Date.now() - 1;
  row.request_payload.leaseOwner = 'dead-process';
  const recovered = fixture(original);
  recovered.startDeviceUpdateRuntime();
  await until(() => row.status === 'updating-plugin');
  await recovered.tick(); await recovered.tick();
  assert.equal(row.status, 'done');
  assert.equal(recovered.dispatches.some(item => item.action.type === 'update-agent'), false, 'recovery must not repeat a completed Agent installation');
  assert.equal(recovered.notifications.length, 1);
});


test('confirmed missing plugin capability settles failure, notifies once and releases machine operations', async () => {
  const f = fixture({}, { unsupported: true });
  const job = await f.requestDeviceUpdate(f.agent, '1.2.3', 'https://fixture');
  await until(() => f.rows.get(job.actionId).status === 'reconnecting');
  await f.tick();
  const row = f.rows.get(job.actionId);
  assert.equal(row.status, 'failed');
  assert.match(row.request_payload.job.error, /目标版本缺少插件升级能力/);
  assert.equal(await f.hasPendingDeviceUpdate('machine'), false);
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0][3], 'failed');
  const count = f.dispatches.length;
  await f.tick(); await f.tick();
  assert.equal(f.dispatches.length, count, 'permanent incompatibility must stop probing');
  assert.equal(f.notifications.length, 1);
});

test('capability transport failures remain retryable without emitting a false failure', async () => {
  const f = fixture({}, { capabilityTransportFailure: true });
  const job = await f.requestDeviceUpdate(f.agent, '1.2.3', 'https://fixture');
  await until(() => f.rows.get(job.actionId).status === 'reconnecting');
  await f.tick();
  assert.equal(f.rows.get(job.actionId).status, 'reconnecting');
  assert.equal(await f.hasPendingDeviceUpdate('machine'), true);
  assert.equal(f.notifications.length, 0);
});

test('valid foreign leases do not occupy candidate slots and expired leases remain recoverable', async () => {
  const f = fixture();
  f.agent.version = '1.2.3';
  for (let i = 0; i < 7; i++) {
    const id = 'candidate-' + i;
    const job = { actionId: id, agentId: 'machine-' + i, ownerSsoId: 'owner', targetVersion: '1.2.3', weaconUrl: 'https://fixture', stage: 'reconnecting', createdAt: Date.now() };
    f.rows.set(id, { action_id: id, agent_id: job.agentId, status: job.stage,
      request_payload: { unifiedUpdate: 1, job, ...(i < 3 ? { leaseOwner: 'other-process', leaseUntil: Date.now() + 180_000 } : i === 3 ? { leaseOwner: 'dead-process', leaseUntil: Date.now() - 1 } : {}) } });
  }
  f.startDeviceUpdateRuntime();
  await until(() => f.rows.get('candidate-5').status === 'updating-plugin');
  for (let i = 0; i < 3; i++) {
    assert.equal(f.rows.get('candidate-' + i).status, 'reconnecting');
    assert.equal(f.rows.get('candidate-' + i).request_payload.leaseOwner, 'other-process');
  }
  assert.equal(f.rows.get('candidate-3').status, 'updating-plugin', 'expired lease is eligible');
  assert.equal(f.rows.get('candidate-6').status, 'reconnecting', 'one tick still admits at most three eligible machines');
  assert.equal(f.dispatches.filter(item => item.action.type === 'ping').length, 3);
});
