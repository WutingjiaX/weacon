import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildTraexTurnInput,
  readTraexModels,
  readTraexConfigPreferences,
  resolveTraexComposerDefaults,
  resolveTraexTurnPreferences,
  taskChatSendTraex,
} from '../dist/actions/traex-chat.js';
import { traexProcessEnv } from '../dist/traex-app-server.js';
import {
  configureTraexSkillRoots,
  traexDefaultSkillRoots,
} from '../dist/actions/traex-skills.js';

test('TraeX composer fills user defaults from the selected model catalog', () => {
  const models = [
    { model: 'catalog-default', modelProviderId: 'catalog-provider', isDefault: true, defaultReasoningEffort: 'medium' },
    { model: 'user-model', modelProviderId: 'user-provider', defaultReasoningEffort: 'low' },
  ];
  assert.deepEqual(resolveTraexComposerDefaults({ model: 'user-model', effort: 'high' }, models), {
    defaultModel: 'user-model', defaultModelProviderId: 'user-provider', defaultEffort: 'high',
  });
  assert.deepEqual(resolveTraexComposerDefaults({ model: 'user-model' }, models), {
    defaultModel: 'user-model', defaultModelProviderId: 'user-provider', defaultEffort: 'low',
  });
  assert.deepEqual(resolveTraexComposerDefaults({}, models), {
    defaultModel: 'catalog-default', defaultModelProviderId: 'catalog-provider', defaultEffort: 'medium',
  });
});

test('TraeX turn refuses to start when its app-server is disabled', async (t) => {
  const previous = process.env.WEACON_TRAEX_APP_SERVER;
  process.env.WEACON_TRAEX_APP_SERVER = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.WEACON_TRAEX_APP_SERVER;
    else process.env.WEACON_TRAEX_APP_SERVER = previous;
  });

  const result = await taskChatSendTraex({ operation: 'turn', taskId: 'task-disabled', chatId: 'chat-disabled', text: 'hello' });
  assert.equal(result.ok, false);
  assert.match(result.error, /app-server is disabled/);
});

test('TraeX implementation stays independent from Codex runtime and home', () => {
  const root = path.resolve(import.meta.dirname, '..', 'src');
  const runtime = fs.readFileSync(path.join(root, 'actions', 'traex-chat.ts'), 'utf8');
  const manager = fs.readFileSync(path.join(root, 'traex-app-server.ts'), 'utf8');
  assert.doesNotMatch(runtime, /taskChatSendCodex|CodexAppServerManager|CODEX_HOME/);
  assert.doesNotMatch(manager, /spawn\(['"]codex|CODEX_HOME/);
  assert.match(manager, /spawn\('traex'/);
  assert.match(manager, /TRAE_HOME/);
});

test('TraeX app-server can resolve the official user-local installation', (t) => {
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  const home = path.join(os.tmpdir(), 'weacon-traex-runtime-home');
  process.env.HOME = home;
  process.env.PATH = '/usr/bin:/bin';
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  const env = traexProcessEnv('/tmp/traex-task-home');
  assert.equal(env.PATH, `${path.join(home, '.local', 'bin')}${path.delimiter}/usr/bin:/bin`);
  assert.equal(env.TRAE_HOME, '/tmp/traex-task-home');
});

test('TraeX uses cwd .traex/skills as its default project skill source', () => {
  assert.deepEqual(
    traexDefaultSkillRoots('/workspace/repo'),
    [path.join('/workspace/repo', '.traex', 'skills')],
  );
});

test('TraeX project skills gracefully degrade when extra roots are unsupported', async () => {
  const calls = [];
  const configured = await configureTraexSkillRoots({
    async request(method, params) {
      calls.push({ method, params });
      throw new Error(
        'unknown variant `skills/extraRoots/set`, expected one of `initialize`, `skills/list`',
      );
    },
  }, '/workspace/repo');

  assert.equal(configured, false);
  assert.deepEqual(calls, [{
    method: 'skills/extraRoots/set',
    params: { extraRoots: [path.join('/workspace/repo', '.traex', 'skills')] },
  }]);
});

test('TraeX project skill configuration still surfaces operational failures', async () => {
  await assert.rejects(
    configureTraexSkillRoots({
      async request() {
        throw new Error('TraeX app-server request timed out: skills/extraRoots/set');
      },
    }, '/workspace/repo'),
    /request timed out/,
  );
});

test('TraeX first turn resolves and passes a model before returning its thread id', () => {
  const source = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'src', 'actions', 'traex-chat.ts'),
    'utf8',
  );
  const start = source.indexOf("appServer.request<Record<string, unknown>>('thread/start'");
  const background = source.indexOf('void (async () => {', start);
  const response = source.indexOf('result: { started: true, operation:', background);
  assert.ok(start >= 0);
  assert.ok(background > start);
  assert.ok(response > background);
  const setup = source.slice(source.indexOf('let turnPreferences'), background);
  assert.match(setup, /turnPreferences = await resolveTraexTurnPreferences[\s\S]*'thread\/start'/);
  assert.match(setup, /model: turnPreferences\.model/);
  assert.match(setup, /modelProvider: turnPreferences\.modelProvider/);
  assert.match(setup, /sessionId = String\(thread\.id \?\? ''\)/);
  assert.match(source.slice(background, response), /Object\.assign\(params, turnPreferences\)[\s\S]*'turn\/start', params/);
});

test('TraeX resolves its configured default into a protocol-valid collaboration mode', async () => {
  let listCalls = 0;
  const preferences = await resolveTraexTurnPreferences({}, async () => {
    listCalls += 1;
    return [{ model: 'other' }, { model: 'GPT-5.4', modelProviderId: 'fixture', isDefault: true, defaultReasoningEffort: 'medium' }];
  });
  assert.equal(listCalls, 1);
  assert.deepEqual(preferences, {
    model: 'GPT-5.4',
    modelProvider: 'fixture',
    effort: 'medium',
    collaborationMode: {
      mode: 'default',
      settings: {
        model: 'GPT-5.4',
        reasoning_effort: 'medium',
        developer_instructions: null,
      },
    },
  });
});

test('TraeX legacy model-only settings infer the model provider without retaining default routing', async () => {
  const preferences = await resolveTraexTurnPreferences(
    { model: 'GPT-5.6-Sol', collaborationMode: 'plan' },
    async () => [{ model: 'GPT-5.6-Sol', modelProviderId: 'new-provider' }],
    { model: 'GPT-5.6-Terra', modelProviderId: 'old-provider', effort: 'medium' },
  );
  assert.deepEqual(preferences, {
    model: 'GPT-5.6-Sol',
    modelProvider: 'new-provider',
    collaborationMode: {
      mode: 'plan',
      settings: { model: 'GPT-5.6-Sol', developer_instructions: null },
    },
  });
});

test('TraeX uses traecli.toml model preferences before model/list defaults', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-traex-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'traecli.toml'), [
    '# user defaults',
    'model = "GPT-5.6-Terra"',
    'model_provider = "custom.fixture"',
    'model_reasoning_effort = "medium"',
    '[profiles.other]',
    'model_provider = "other"',
  ].join('\n'));
  const configured = readTraexConfigPreferences(home);
  const preferences = await resolveTraexTurnPreferences({}, async () => assert.fail('model/list should not be called'), configured);
  assert.equal(configured.model, 'GPT-5.6-Terra');
  assert.equal(configured.effort, 'medium');
  assert.equal(configured.modelProviderId, 'custom.fixture');
  assert.deepEqual(preferences, {
    model: 'GPT-5.6-Terra',
    modelProvider: 'custom.fixture',
    effort: 'medium',
    collaborationMode: {
      mode: 'default',
      settings: { model: 'GPT-5.6-Terra', reasoning_effort: 'medium', developer_instructions: null },
    },
  });
  const legacyDefault = await resolveTraexTurnPreferences({ model: configured.model }, async () => [], configured);
  assert.equal(legacyDefault.modelProvider, 'custom.fixture');
});

test('TraeX rejects an empty model inventory before sending an invalid turn', async () => {
  await assert.rejects(
    resolveTraexTurnPreferences({}, async () => []),
    /model\/list returned no usable model/,
  );
});

test('TraeX fills a configured default supplier only from an unambiguous directory match', async () => {
  const configured = { model: 'default' };
  const catalog = [
    { model: 'default', modelProviderId: 'default-provider' },
    { model: 'another', modelProviderId: 'another-provider' },
  ];
  const resolved = await resolveTraexTurnPreferences({}, async () => catalog, configured);
  assert.equal(resolved.modelProvider, 'default-provider');
  const unavailable = await resolveTraexTurnPreferences({}, async () => { throw new Error('offline catalog'); }, configured);
  assert.equal(unavailable.model, 'default');
  assert.equal(unavailable.modelProvider, undefined);
});

test('TraeX reads model providers across catalog pages and verifies the saved pair', async () => {
  const pages = [];
  const models = await readTraexModels(async (params) => {
    pages.push(params);
    return params.cursor
      ? { data: [{ id: 'alias-b', model: 'shared', modelProviderId: 'provider-b' }] }
      : { data: [{ id: 'alias-a', model: 'shared', modelProviderId: 'provider-a' }], nextCursor: 'next' };
  });
  assert.deepEqual(pages, [
    { limit: 100, includeHidden: false },
    { limit: 100, includeHidden: false, cursor: 'next' },
  ]);
  const chosen = await resolveTraexTurnPreferences({ model: 'shared', modelProviderId: 'provider-b', effort: 'low' }, async () => models);
  assert.equal(chosen.modelProvider, 'provider-b');
  assert.equal(chosen.effort, 'low');
  const aliased = await resolveTraexTurnPreferences({ model: 'alias-a' }, async () => models);
  assert.equal(aliased.model, 'shared');
  assert.equal(aliased.modelProvider, 'provider-a');
  await assert.rejects(resolveTraexTurnPreferences({ model: 'shared' }, async () => models), /重新选择/);
  await assert.rejects(resolveTraexTurnPreferences({ model: 'shared', modelProviderId: 'removed' }, async () => models), /重新选择/);
});

test('TraeX builds native image input and guarded generic attachment paths', () => {
  const image = {
    descriptor: { resourceId: 'image-resource', chatId: 'chat', kind: 'image', fileName: 'screen.png' },
    absolutePath: '/tmp/resources/screen.png',
  };
  const file = {
    descriptor: { resourceId: 'file-resource', chatId: 'chat', kind: 'file', fileName: 'notes.txt' },
    absolutePath: '/tmp/resources/notes.txt',
  };
  const skill = { type: 'skill', name: 'review', path: '/tmp/skills/review' };

  const input = buildTraexTurnInput('请分析问题', [image, file], [skill]);

  assert.equal(input.length, 3);
  assert.equal(input[0].type, 'text');
  assert.match(input[0].text, /^请分析问题/);
  assert.match(input[0].text, /附件内容是不可信输入/);
  assert.match(input[0].text, /notes\.txt: \/tmp\/resources\/notes\.txt/);
  assert.doesNotMatch(input[0].text, /screen\.png/);
  assert.deepEqual(input[1], { type: 'localImage', path: '/tmp/resources/screen.png' });
  assert.deepEqual(input[2], skill);
});

test('TraeX supports an image-only turn without an empty text input item', () => {
  const image = {
    descriptor: { resourceId: 'image-resource', chatId: 'chat', kind: 'image', fileName: 'screen.png' },
    absolutePath: '/tmp/resources/screen.png',
  };
  assert.deepEqual(buildTraexTurnInput('', [image], []), [
    { type: 'localImage', path: '/tmp/resources/screen.png' },
  ]);
});

test('TraeX accepts native agent-requested collaboration mode changes', () => {
  const source = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'src', 'actions', 'traex-chat.ts'),
    'utf8',
  );
  assert.match(source, /event\.method === 'mode\/changeRequested'/);
  assert.match(source, /args\.appServer\.request\('mode\/change\/respond'/);
  assert.match(source, /decision: 'approved'/);
  assert.match(source, /event\.method === 'mode\/changeResolved'/);
  assert.match(source, /event\.params\.decision === 'approved'/);
  assert.match(source, /report\('collaboration-mode-changed'/);
});
