import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { publishLocalControl } from '../dist/local-control.js';
import { configureHome, fingerprint } from '../dist/local-chats/store.js';
import { verifyLocalSessionProof } from '../dist/local-chats/session-proof.js';
import { launchLocalTraexChat } from '../dist/local-chats/traex-launch.js';

// Explicit native acceptance command: no credentials or real model service.
execFileSync('traex', ['--version'], { stdio: 'ignore' });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-traex-'));
const home = path.join(root, '.trae');
const workspace = path.join(root, 'workspace');
const asset = path.join(root, 'AGENTS.md');
fs.mkdirSync(home);
fs.mkdirSync(workspace);
fs.writeFileSync(asset, 'Use the isolated TraeX fixture.');
const domains = ['HOME', 'TRAE_HOME', 'WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_AUTH', 'WEACON_URL'];
const previous = new Map(domains.map(key => [key, process.env[key]]));
process.env.HOME = root;
process.env.TRAE_HOME = home;
process.env.WEACON_URL = 'http://127.0.0.1:9';
process.env.WEACON_AUTH = 'isolated-placeholder';
delete process.env.WEACON_MANAGED_SESSION;
delete process.env.WEACON_TASK_CONTEXT_TOKEN;
let platformMode = 'denied';
let lostAck = false;
let calls = 0;
const observed = [];
const requests = [];
const model = http.createServer(async (req, res) => {
  const data = [];
  for await (const chunk of req) data.push(chunk);
  requests.push(Buffer.concat(data).toString());
  calls++;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, payload) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  send('response.created', { response: { id: 'fixture', status: 'in_progress', output: [] } });
  const item = { type: 'message', id: 'answer', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'native TraeX Agent answer' }] };
  send('response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } });
  send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { id: 'fixture', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  res.end();
}).listen(0, '127.0.0.1');
await once(model, 'listening');
fs.writeFileSync(path.join(home, 'traecli.toml'), `model="gpt-5.4"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Fixture"\nbase_url="http://127.0.0.1:${model.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nrequest_max_retries=0\nstream_max_retries=0\n`);

const broker = http.createServer(async (req, res) => {
  const input = [];
  for await (const chunk of req) input.push(chunk);
  try {
    const body = JSON.parse(Buffer.concat(input).toString());
    assert.equal(req.headers.authorization, `Bearer ${control.token}`);
    assert.equal(req.url, '/internal/local-chats/agent');
    assert.ok(['start', 'status'].includes(body.operation));
    if (body.operation === 'start') assert.deepEqual(body.agentRef, { scope: 'team', teamId: 17, agentId: 3 });
    const session = verifyLocalSessionProof(body.sessionProof);
    assert.equal(session.provider, 'traex');
    assert.equal(session.cwd, workspace);
    assert.equal(fs.existsSync(session.transcriptPath), false, 'real first user input is deferred');
    observed.push({ ...session, operation: body.operation });
    if (platformMode === 'denied') { res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'Platform denied' })); return; }
    if (body.operation === 'start' && !lostAck) {
      assert.equal(calls, 0, 'the first attempt is recorded but has not started the native turn');
      lostAck = true;
      res.writeHead(503);
      res.end(JSON.stringify({ ok: false, code: 'LOCAL_AGENT_PLATFORM_UNAVAILABLE', error: 'Platform unavailable' }));
      return;
    }
    if (body.operation === 'status') {
      assert.equal(calls, 0, 'reconciling the platform receipt must not send a native turn');
      control = publishLocalControl(broker.address().port, undefined, fingerprint());
      res.writeHead(401);
      res.end(JSON.stringify({ ok: false, error: 'invalid local control token' }));
      return;
    }
    res.end(JSON.stringify({ ok: true, activationId: 'fixture-act', state: 'pending_native', entrypoint: asset }));
  } catch (error) {
    res.writeHead(400);
    res.end(JSON.stringify({ ok: false, error: error.message }));
  }
}).listen(0, '127.0.0.1');
await once(broker, 'listening');
let control = publishLocalControl(broker.address().port, undefined, fingerprint());
configureHome('traex', home, true);
const launch = { cwd: workspace, agentId: 3, scope: 'team', teamId: 17, prompt: 'Isolated task after Weacon activation' };
try {
  await assert.rejects(launchLocalTraexChat(launch), /Platform denied/);
  assert.equal(calls, 0, 'platform failure must leave the native prompt untouched');
  platformMode = 'lost-ack';
  assert.equal(await launchLocalTraexChat(launch), 0);
  assert.ok(calls > 0);
  assert.deepEqual(observed.map(({ operation }) => operation), ['start', 'start', 'status', 'start']);
  assert.notEqual(observed[0].sessionId, observed[1].sessionId);
  assert.ok(observed.slice(1).every((session) => session.sessionId === observed[1].sessionId));
  assert.ok(requests.some(raw => raw.includes(launch.prompt) && raw.includes(asset)));
  assert.ok(requests.every(raw => !raw.includes(control.token) && !raw.includes(process.env.WEACON_AUTH)));
  const rows = fs.readFileSync(observed[1].transcriptPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.find(row => row.type === 'session_meta').payload.id, observed[1].sessionId);
  assert.ok(rows.some(row => JSON.stringify(row).includes(launch.prompt)));
  console.log('TraeX launch recovers a lost platform reply on the same native session before sending the task');
} finally {
  for (const server of [broker, model]) { server.closeAllConnections(); server.close(); }
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
}
