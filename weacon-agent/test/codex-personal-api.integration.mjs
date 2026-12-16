// Explicit, offline integration check against the installed Codex executable.
// Uses temporary homes and a loopback fixture, never a real model or API Key.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexAppServerManager } from '../dist/codex-app-server.js';

test('installed Codex reads LiteLLM config/catalog, connects directly and resumes with the selected model', { timeout: 60_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-codex-api-smoke-'));
  const requests = [];
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    requests.push({ path: req.url, authorization: req.headers.authorization, headers: req.headers, body });
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    const tools = (body.tools ?? []).flatMap((tool) => tool.type === 'namespace' ? tool.tools.map((entry) => ({ ...entry, name: `${tool.name}.${entry.name}` })) : [tool]);
    const execTool = tools.find((tool) => tool.name === 'exec_command' || tool.name === 'functions.exec_command');
    const toolCall = requests.length === 1 && execTool
      ? { type: 'function_call', id: 'fc_probe', call_id: 'call_probe', name: execTool.name, arguments: JSON.stringify({ cmd: 'printf weacon-tool-probe', max_output_tokens: 30 }), status: 'completed' }
      : null;
    const message = toolCall ?? { type: 'message', id: 'msg_probe', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: 'weacon api probe OK', annotations: [] }] };
    const response = { id: `resp_${requests.length}`, object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, status: 'completed', output: [message], usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = toolCall ? [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: toolCall },
      { type: 'response.output_item.done', output_index: 0, item: toolCall },
      { type: 'response.completed', response },
    ] : [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', item_id: message.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: 'weacon api probe OK' },
      { type: 'response.output_text.done', item_id: message.id, output_index: 0, content_index: 0, text: 'weacon api probe OK' },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response },
    ];
    for (const [sequence_number, event] of events.entries()) res.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const manager = new CodexAppServerManager(root);
  const events = [];
  manager.subscribe((event) => events.push(event));
  try {
    const runtime = { apiKey: 'turn', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'weacon-test-model', sessionId: 'weacon-chat',
      models: ['weacon-test-model', 'weacon-second-model'].map(id => ({ id, name: id, images: false, efforts: [] })) };
    await manager.configurePersonalApi(runtime);
    const catalog = await manager.request('model/list', {});
    assert.deepEqual(catalog.data.map(model => model.model), runtime.models.map(model => model.id));
    const started = await manager.request('thread/start', { cwd: root, model: runtime.model, approvalPolicy: 'never', sandbox: 'workspace-write' });
    const threadId = started.thread.id;
    const run = async () => {
      const completed = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { unsubscribe(); reject(new Error('turn did not complete')); }, 20_000);
        const unsubscribe = manager.subscribe((event) => {
          if (event.method === 'turn/completed') { clearTimeout(timer); unsubscribe(); resolve(event.params.turn); }
        });
      });
      await manager.request('turn/start', { threadId, input: [{ type: 'text', text: 'Reply OK', text_elements: [] }], model: runtime.model });
      const turn = await completed;
      assert.equal(turn.status, 'completed', JSON.stringify(turn.error));
    };
    await run();
    runtime.model = 'weacon-second-model';
    runtime.apiKey = 'completed';
    await manager.configurePersonalApi(runtime);
    const resumed = await manager.request('thread/resume', { threadId, cwd: root });
    assert.equal(resumed.model, 'weacon-second-model');
    assert.equal(resumed.modelProvider, 'litellm');
    await run();
    assert.equal(requests.length, 3, JSON.stringify(requests[0].body.tools.map((tool) => ({ type: tool.type, name: tool.name }))));
    assert.equal(requests[0].authorization, 'Bearer turn');
    assert.equal(requests.at(-1).authorization, 'Bearer completed');
    assert.equal(requests[0].body.model, 'weacon-test-model');
    assert.equal(requests.at(-1).body.model, 'weacon-second-model');
    for (const request of requests) {
      assert.equal(request.headers['x-pass-extra'], '{"session_id":"weacon-chat"}');
      assert.equal(request.headers['x-model-max-output-tokens'], '32000');
      assert.equal(request.headers.upgrade, undefined);
      assert.equal(request.body.reasoning?.effort, undefined, 'undeclared effort uses the provider default');
    }
    assert.equal(requests[0].body.stream, true);
    assert.ok(events.some((event) => event.method === 'item/agentMessage/delta'));
    assert.ok(requests[1].body.input.some((item) => item.type === 'function_call_output' && JSON.stringify(item.output).includes('weacon-tool-probe')));
    assert.ok(requests[1].body.input.length > requests[0].body.input.length);
    assert.equal(fs.existsSync(path.join(root, 'auth.json')), false);
    assert.equal(JSON.stringify(fs.readdirSync(root)).includes(runtime.apiKey), false);
    const idleChild = manager.child;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('personal app-server did not exit after its idle grace period')), 35_000);
      idleChild.once('close', () => { clearTimeout(timer); resolve(); });
    });
  } finally {
    await manager.shutdown();
    await new Promise((resolve) => server.close(resolve));
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
