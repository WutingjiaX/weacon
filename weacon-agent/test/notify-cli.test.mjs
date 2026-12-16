import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['dist/cli.js', ...args], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('notify targets the agent owner and queues a durable channel payload', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const server = http.createServer((_req, res) => {
    res.writeHead(503);
    res.end('retry');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === 'object');

  const result = await run([
    'notify',
    'Build finished',
    '--title',
    'Build result',
    '--channel',
    'platform',
    '--level',
    'success',
    '--weacon-url',
    `http://127.0.0.1:${address.port}`,
    '--json',
  ], { ...process.env, HOME: home });

  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(output.status, 'queued');
  assert.equal(output.recipient, 'agent-owner');
  const outbox = path.join(home, '.weacon', 'callback-outbox');
  const files = fs.readdirSync(outbox);
  assert.equal(files.length, 1);
  const envelope = JSON.parse(fs.readFileSync(path.join(outbox, files[0]), 'utf8'));
  assert.equal(envelope.body.actionType, 'agent-notify');
  assert.equal(envelope.body.type, 'notify');
  assert.deepEqual(envelope.body.payload, {
    title: 'Build result',
    message: 'Build finished',
    level: 'success',
    channel: 'platform',
  });
});

test('notify rejects attempts to use an unsupported channel', async () => {
  const result = await run(['notify', 'hello', '--channel', 'someone-else'], process.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--channel must be one of/);
});

test('notify queues an owner-bound User Bot group card payload', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-user-bot-notify-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = await run([
    'notify', 'Release ready', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--weacon-url', 'http://127.0.0.1:1', '--json',
  ], { ...process.env, HOME: home });

  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(output.recipient, 'user-bot-group');
  assert.equal(output.botId, 'cli_app_123');
  assert.equal(output.groupId, 'oc_group_456');
  const outbox = path.join(home, '.weacon', 'callback-outbox');
  const [file] = fs.readdirSync(outbox);
  const envelope = JSON.parse(fs.readFileSync(path.join(outbox, file), 'utf8'));
  assert.equal(envelope.body.payload.botId, 'cli_app_123');
  assert.equal(envelope.body.payload.groupId, 'oc_group_456');
});

test('notify requires botid when groupid is provided', async () => {
  const result = await run(['notify', 'hello', '--groupid', 'oc_group_456'], process.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--groupid requires --botid/);
});

test('notify queues a structured form schema for an existing chat', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-form-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const form = { version: 1, fields: [{ key: 'weather', label: '天气', type: 'select',
    options: [{ label: '晴', value: 'sunny' }] }], prompt: { template: '天气：{{weather.label}}' } };
  const result = await run(['notify', '请填写天气', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--chatid', 'chat_789', '--form-json', JSON.stringify(form),
    '--weacon-url', 'http://127.0.0.1:1', '--json'], { ...process.env, HOME: home });
  assert.equal(result.code, 0, result.stderr);
  const dir = path.join(home, '.weacon', 'callback-outbox');
  const [file] = fs.readdirSync(dir);
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  assert.equal(envelope.body.payload.chatId, 'chat_789');
  assert.equal(envelope.body.payload.interaction.type, 'form');
  assert.equal(envelope.body.payload.interaction.schema.fields[0].key, 'weather');
});

test('notify form requires bot group and chat targeting', async () => {
  const result = await run(['notify', 'hello', '--channel', 'bot', '--form-json',
    '{"version":1,"fields":[{"key":"weather","label":"天气","type":"input"}]}'], process.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--form-json requires --channel bot, --botid, --groupid, and --chatid/);
});

test('notify rejects malformed form JSON', async () => {
  const result = await run(['notify', 'hello', '--channel', 'bot', '--form-json', '{'], process.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--form-json must be valid JSON/);
});

test('notify rejects a prompt template that references an unknown field', async () => {
  const form = { version: 1, fields: [{ key: 'weather', label: '天气', type: 'input' }],
    prompt: { template: '城市：{{city.label}}' } };
  const result = await run(['notify', 'hello', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--chatid', 'chat_789', '--form-json', JSON.stringify(form)], process.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /prompt template placeholder is invalid: city\.label/);
});

test('notify rejects chat targeting without a form', async () => {
  const result = await run(['notify', 'hello', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--chatid', 'chat_789'], process.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--chatid requires --form-json/);
});

test('notify accepts a v2 form with submit and HTTPS link actions', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-v2-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const form = { version: 2, fields: [{ key: 'weather', label: '天气', type: 'input' }], actions: [
    { key: 'submit', type: 'submit_prompt', label: '发送', prompt: { template: '天气：{{weather.value}}' } },
    { key: 'docs', type: 'open_url', label: '查看说明', url: 'https://example.com/weather' },
  ] };
  const result = await run(['notify', '天气', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--chatid', 'chat_789', '--form-json', JSON.stringify(form),
    '--weacon-url', 'http://127.0.0.1:1', '--json'], { ...process.env, HOME: home });
  assert.equal(result.code, 0, result.stderr);
  const dir = path.join(home, '.weacon', 'callback-outbox');
  const [file] = fs.readdirSync(dir);
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  assert.equal(envelope.body.payload.interaction.schema.actions[0].conversationKind, 'resume_chat');
});

test('notify accepts configurable resume and new chat submit actions', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-conversation-kind-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const form = { version: 2, fields: [{ key: 'request', label: '需求', type: 'textarea' }], actions: [
    { key: 'resume', type: 'submit_prompt', label: '续聊当前对话', conversationKind: 'resume_chat' },
    { key: 'create', type: 'submit_prompt', label: '新建对话', conversationKind: 'new_chat',
      prompt: { template: '新需求：{{request.value}}' } },
  ] };
  const result = await run(['notify', '请选择处理方式', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--chatid', 'chat_789', '--form-json', JSON.stringify(form),
    '--weacon-url', 'http://127.0.0.1:1', '--json'], { ...process.env, HOME: home });
  assert.equal(result.code, 0, result.stderr);
  const dir = path.join(home, '.weacon', 'callback-outbox');
  const [file] = fs.readdirSync(dir);
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  assert.deepEqual(envelope.body.payload.interaction.schema.actions.map((action) => action.conversationKind),
    ['resume_chat', 'new_chat']);
});

test('notify defaults submit actions to resume_chat and rejects invalid conversation kinds', async () => {
  const invalid = { version: 2, fields: [{ key: 'request', label: '需求', type: 'input' }],
    actions: [{ key: 'submit', type: 'submit_prompt', label: '发送', conversationKind: 'fork_chat' }] };
  const result = await run(['notify', '需求', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--chatid', 'chat_789', '--form-json', JSON.stringify(invalid)], process.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /conversationKind must be resume_chat or new_chat/);
});

test('notify rejects non-HTTPS link actions', async () => {
  const form = { version: 2, fields: [{ key: 'weather', label: '天气', type: 'input' }],
    actions: [{ key: 'link', type: 'open_url', label: '打开', url: 'http://example.com' }] };
  const result = await run(['notify', '天气', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--chatid', 'chat_789', '--form-json', JSON.stringify(form)], process.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /URL must be HTTPS/);
});

test('notify accepts an owner-scoped webhook target action', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-webhook-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const form = { version: 2, fields: [{ key: 'weather', label: '天气', type: 'input' }],
    actions: [{ key: 'sync', type: 'webhook', label: '同步', targetId: 'weather_sync', includeForm: true }] };
  const result = await run(['notify', '天气', '--channel', 'bot', '--botid', 'cli_app_123',
    '--groupid', 'oc_group_456', '--chatid', 'chat_789', '--form-json', JSON.stringify(form),
    '--weacon-url', 'http://127.0.0.1:1', '--json'], { ...process.env, HOME: home });
  assert.equal(result.code, 0, result.stderr);
});

test('notify merges explicit style flags by field and persists styles beside forms', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-ui-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ui = { header: { color: 'blue', subtitle: 'JSON subtitle', tags: [{ text: '待验收', color: 'orange' }] },
    body: { format: 'markdown', size: 'large', align: 'center', color: 'grey' } };
  const form = { version: 1, fields: [{ key: 'reply', label: '答复', type: 'input' }] };
  const result = await run(['notify', '**literal**', '--title', 'Styled', '--channel', 'bot', '--level', 'success',
    '--botid', 'cli_app', '--groupid', 'oc_group', '--chatid', 'chat', '--form-json', JSON.stringify(form),
    '--ui-json', JSON.stringify(ui), '--header-color', 'purple', '--subtitle', 'Flag subtitle', '--body-format', 'plain',
    '--weacon-url', 'http://127.0.0.1:1', '--json'], { ...process.env, HOME: home });
  assert.equal(result.code, 0, result.stderr);
  const dir = path.join(home, '.weacon', 'callback-outbox');
  const [file] = fs.readdirSync(dir);
  const { body: { payload } } = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  assert.equal(payload.level, 'success');
  assert.equal(payload.message, '**literal**');
  assert.equal(payload.interaction.schema.fields[0].key, 'reply');
  assert.deepEqual(payload.ui, {
    header: { ...ui.header, color: 'purple', subtitle: 'Flag subtitle' },
    body: { ...ui.body, format: 'plain' },
  });
});

test('notify supports standalone style flags with the default all channel', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-style-flags-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = await run(['notify', '**literal**', '--header-color', 'purple', '--body-format', 'plain',
    '--weacon-url', 'http://127.0.0.1:1', '--json'], { ...process.env, HOME: home });
  assert.equal(result.code, 0, result.stderr);
  const dir = path.join(home, '.weacon', 'callback-outbox');
  const [file] = fs.readdirSync(dir);
  const { body: { payload } } = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  assert.equal(payload.channel, 'all');
  assert.deepEqual(payload.ui, { header: { color: 'purple' }, body: { format: 'plain' } });
});

test('notify rejects invalid UI before creating an outbox event', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-notify-invalid-ui-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [args, error] of [
    [['--ui-json', '{'], /must be valid JSON/],
    [['--ui-json', 'null'], /must be an object/],
    [['--ui-json', '{"header":{"padding":"12px"}}'], /padding is not supported/],
    [['--header-color', '#ff0000'], /ui.header.color must be one of/],
    [['--subtitle', ''], /subtitle must contain/],
    [['--body-format', 'html'], /ui.body.format must be one of/],
    [['--ui-json', '{"body":{"format":"plain","color":"red"}}', '--body-format', 'markdown'], /requires body format plain/],
    [['--channel', 'platform', '--header-color', 'blue'], /cannot be used/],
    [['--channel', 'platform', '--ui-json', '{}'], /cannot be used/],
    [['--ui-json', ' '.repeat(8193)], /must not exceed 8 KiB/],
  ]) {
    const result = await run(['notify', 'test', ...args, '--weacon-url', 'http://127.0.0.1:1'], { ...process.env, HOME: home });
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, error);
  }
  assert.equal(fs.existsSync(path.join(home, '.weacon', 'callback-outbox')), false);
});
