import { inlineImagesWithoutResources } from '../../platform/app/lib/chatInlineImageResources.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { withCodexImageHashes } from '../dist/actions/codex-user-visuals.js';
import { readCodexSessionHistory } from '../dist/actions/session-history.js';
import * as pending from '../../platform/app/lib/pendingUserMessages.mjs';
import * as accepted from '../../platform/app/lib/acceptedUserMessages.mjs';
import * as groups from '../../platform/app/lib/appServerUserMessages.mjs';
import * as roles from '../../platform/app/lib/appServerMessageRole.mjs';

// Exercise the actual consuming reducer and image extractor, without changing
// either UI implementation or relying on a separately compiled Platform build.
const imageSource = fs.readFileSync(new URL('../../platform/app/components/ChatInlineImages.tsx', import.meta.url), 'utf8');
const imageAst = ts.createSourceFile('images.tsx', imageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const imageFunctions = imageAst.statements.filter((node) => ts.isFunctionDeclaration(node)
  && ['inlineImage', 'extractChatInlineImages'].includes(node.name?.text));
const imageCode = ts.transpileModule(imageFunctions.map((node) => node.getText(imageAst)).join('\n').replaceAll('export ', ''), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const extractImages = new Function('SAFE_IMAGE_TYPES', 'BASE64_PATTERN', `${imageCode}; return extractChatInlineImages;`)(
  new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']), /^[A-Za-z0-9+/]*={0,2}$/,
);
const panelExports = {};
const panelCode = ts.transpileModule(fs.readFileSync(new URL('../../platform/app/tasks-app-server-chat-panel.tsx', import.meta.url), 'utf8')
  + '\nexport { reduceAppServerEvents, mergeEvents };', { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;
const imports = { antd: { Typography: {} }, './lib/pendingUserMessages.mjs': pending,
  './lib/appServerUserMessages.mjs': groups, './lib/acceptedUserMessages.mjs': accepted,
  './lib/appServerMessageRole.mjs': roles, './chat-compaction-state': { terminalChatActionStatuses: () => new Map() },
  './components/ChatInlineImages': { extractChatInlineImages: extractImages, inlineImagesWithoutResources } };
new Function('require', 'exports', panelCode)((name) => imports[name] ?? {}, panelExports);
const actor = (id) => ({ id, name: id, avatar: `${id}.png` });
const image = (text = 'image') => ({ type: 'input_image', image_url: `data:image/png;base64,${Buffer.from(text).toString('base64')}` });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-canonical-images-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const chatId = '22222222-2222-4222-8222-222222222222';
  const resourceRoot = path.join(root, 'resources');
  const sessionPath = path.join(root, 'sessions', `rollout-${sessionId}.jsonl`);
  const rows = [{ type: 'session_meta', payload: { id: sessionId } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'same-turn' } }];
  const append = (id, client, text, visuals, responseId = id) => {
    rows.push({ type: 'event_msg', payload: { type: 'user_message', message: text } },
      { type: 'response_item', payload: { type: 'message', ...(responseId ? { id: responseId } : {}),
        role: 'user', content: [{ type: 'input_text', text }, ...visuals] } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'same-turn', item: {
        type: 'UserMessage', id, client_id: client, content: [{ type: 'text', text }] } } });
  };
  const read = () => {
    fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
    fs.writeFileSync(sessionPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    return readCodexSessionHistory(sessionId, root, chatId, resourceRoot);
  };
  const project = (events) => events.map((row) => ({
    actionId: row.action_id, stage: row.type, createdAt: row.created_at,
    payload: { ...row.payload, ...(row.payload.messageId ? { actor: actor(row.payload.messageId) } : {}) },
  }));
  const render = (history) => panelExports.reduceAppServerEvents(project(history.events), 'Codex');
  const mergeAndRender = (current, incoming) => panelExports.reduceAppServerEvents(
    panelExports.mergeEvents(project(current), project(incoming)), 'Codex');
  const resource = (targetChat = chatId, metadata = true, bytes = 'image', resourceId = '33333333-3333-4333-8333-333333333333') => {
    const dir = path.join(resourceRoot, targetChat), file = path.join(dir, resourceId + '.png');
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, bytes);
    if (metadata) fs.writeFileSync(path.join(dir, resourceId + '.meta.json'), JSON.stringify({
      resourceId, chatId: targetChat, kind: 'image', fileName: 'picture.png', mimeType: 'image/png',
      byteSize: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex'), status: 'ready', extension: 'png',
    }));
    return file;
  };
  return { rows, append, read, render, mergeAndRender, resource, chatId, project };
}

test('canonical prompts retain exact-ID response images and render one attributed bubble after refresh', (t) => {
  const f = fixture(t), visual = image();
  f.append('native-a', 'alice', 'look at this', [visual]);
  const first = f.read(), refreshed = f.read();
  const native = first.events.find((event) => event.payload.event?.params?.item?.type === 'userMessage');
  assert.deepEqual(native.payload.event.params.item.content, withCodexImageHashes([visual]));
  const messages = f.render(refreshed);
  assert.equal(messages.length, 1); assert.equal(messages[0].kind, 'user');
  assert.equal(messages[0].actor.id, 'alice'); assert.equal(messages[0].text, 'look at this');
  assert.equal(messages[0].images[0].dataUrl, visual.image_url);
  assert.deepEqual(f.render(first), messages);
  const live = f.render({ events: [
    { action_id: 'live-turn', type: 'started', payload: { seq: 0, sessionId: first.sessionId,
      messageId: 'alice', text: 'look at this' } },
    { action_id: 'live-turn', type: 'progress', payload: { seq: 1, sessionId: first.sessionId,
      messageId: 'alice', event: { method: 'item/completed', params: { threadId: first.sessionId,
        item: { id: 'native-a', clientId: 'alice', type: 'userMessage', content: withCodexImageHashes([{ type: 'text', text: 'look at this' }, visual]) } } } } },
  ] });
  const presentation = (rows) => rows.map(({ kind, text, actor, images, resources }) => ({ kind, text, actor, images, resources }));
  assert.deepEqual(presentation(live), presentation(messages));
});

test('current Chat image resources win over inline representations without duplicate galleries', (t) => {
  const f = fixture(t), file = f.resource();
  f.append('native-a', 'alice', 'look', [image()]);
  f.rows.at(-1).payload.item.content.push({ type: 'localImage', path: file });
  const messages = f.render(f.read());
  assert.equal(messages.length, 1); assert.equal(messages[0].resources.length, 1);
  assert.equal(messages[0].resources[0].chatId, f.chatId);
  assert.deepEqual(messages[0].images, []);
});

test('lost resource metadata and other-Chat paths preserve native inline bytes without widening resource reads', (t) => {
  for (const file of [f => f.resource(f.chatId, false), f => f.resource('44444444-4444-4444-8444-444444444444')]) {
    const f = fixture(t), path = file(f);
    f.append('native-a', 'alice', 'look', [image()]);
    f.rows.at(-1).payload.item.content.push({ type: 'localImage', path });
    const history = f.read();
    assert.deepEqual(history.events.find((event) => event.type === 'started').payload.resources, []);
    const [message] = f.render(history);
    assert.equal(message.actor.id, 'alice'); assert.equal(message.images.length, 1);
    assert.equal(message.images[0].dataUrl, image().image_url);
  }
});

test('multiple senders in one turn keep identical prompts and pictures as distinct real inputs', (t) => {
  const f = fixture(t);
  f.append('native-a', 'alice', 'same text', [image('same picture')]);
  f.append('native-b', 'bob', 'same text', [image('same picture')]);
  const messages = f.render(f.read());
  assert.deepEqual(messages.map((message) => [message.kind, message.actor.id, message.text, message.images.length]), [
    ['user', 'alice', 'same text', 1], ['user', 'bob', 'same text', 1],
  ]);
});

test('native IDs associate different images correctly even when response records are reordered', (t) => {
  const f = fixture(t);
  f.append('native-a', 'alice', 'same text', [image('alice image')]);
  f.append('native-b', 'bob', 'same text', [image('bob image')]);
  const responses = f.rows.filter((row) => row.type === 'response_item').reverse();
  const others = f.rows.filter((row) => row.type !== 'response_item');
  f.rows.splice(0, f.rows.length, ...others.slice(0, 2), ...responses, ...others.slice(2));
  const messages = f.render(f.read());
  assert.deepEqual(messages.map((message) => [message.actor.id, message.images[0].dataUrl]), [
    ['alice', image('alice image').image_url], ['bob', image('bob image').image_url],
  ]);
});

test('image-only canonical input uses explicit native identity and displays exactly once', (t) => {
  const f = fixture(t);
  f.append('native-a', 'alice', '', [image()]);
  const messages = f.render(f.read());
  assert.equal(messages.length, 1); assert.equal(messages[0].kind, 'user');
  assert.equal(messages[0].actor.id, 'alice'); assert.equal(messages[0].images.length, 1);
});

test('unidentified response images remain unattributed galleries, without repeated prompt text or guessed same-turn ownership', (t) => {
  const f = fixture(t);
  f.append('native-a', 'alice', 'same text', [image('first')], null);
  f.append('native-b', 'bob', 'same text', [image('second')], null);
  const messages = f.render(f.read());
  const users = messages.filter((message) => message.kind === 'user');
  const images = messages.filter((message) => message.kind === 'image');
  assert.deepEqual(users.map((message) => [message.actor.id, message.text]), [['alice', 'same text'], ['bob', 'same text']]);
  assert.equal(images.length, 2);
  assert.ok(images.every((message) => message.role === 'user' && message.actor === undefined));
  assert.deepEqual(images.map((message) => message.images[0].dataUrl), [image('first').image_url, image('second').image_url]);
});

test('identical unassociated pictures from different real inputs are not collapsed by pixel content', (t) => {
  const f = fixture(t);
  f.append('native-a', 'alice', 'same text', [image()], null);
  f.append('native-b', 'bob', 'same text', [image()], null);
  const messages = f.render(f.read());
  assert.equal(messages.filter((message) => message.kind === 'user').length, 2);
  assert.equal(messages.filter((message) => message.kind === 'image').length, 2);
});

test('native canonical visual content survives without any response-item copy', (t) => {
  const f = fixture(t), visual = image();
  f.append('native-a', 'alice', 'look', []);
  f.rows.at(-1).payload.item.content.push(visual);
  const [message] = f.render(f.read());
  assert.equal(message.images[0].dataUrl, visual.image_url); assert.equal(message.actor.id, 'alice');
});

test('inline visual copies with an exact native ID are rendered once within the same prompt', (t) => {
  const f = fixture(t), visual = image();
  f.append('native-a', 'alice', 'look', [visual]);
  f.rows.at(-1).payload.item.content.push(visual);
  const messages = f.render(f.read());
  assert.equal(messages.length, 1); assert.equal(messages[0].images.length, 1);
});

test('conflicting native and client IDs do not attribute a response picture to either sender', (t) => {
  const f = fixture(t);
  f.append('native-a', 'alice', 'same', [image()]);
  f.append('native-b', 'bob', 'same', []);
  f.rows.find((row) => row.type === 'response_item').payload.client_id = 'bob';
  const messages = f.render(f.read());
  assert.equal(messages.filter((message) => message.kind === 'user').length, 2);
  const [visual] = messages.filter((message) => message.kind === 'image');
  assert.equal(visual.actor, undefined); assert.equal(visual.images.length, 1);
});

for (const ready of [[true, true], [true, false], [false, true], [false, false]]) {
  test(`multi-image prompt keeps every picture with metadata ready=${ready.join(',')}`, (t) => {
    const f = fixture(t), bytes = ['image-a', 'image-b'];
    const files = bytes.map((value, index) => f.resource(f.chatId, ready[index], value,
      index === 0 ? '33333333-3333-4333-8333-333333333333' : '55555555-5555-4555-8555-555555555555'));
    f.append('native-a', 'alice', 'two pictures', bytes.map(image));
    f.rows.at(-1).payload.item.content.push(...files.map((path) => ({ type: 'localImage', path })));
    const history = f.read(), [message] = f.render(history);
    assert.equal(message.actor.id, 'alice'); assert.equal(message.kind, 'user');
    assert.equal(message.resources.length, ready.filter(Boolean).length);
    assert.deepEqual(message.images.map((visual) => visual.dataUrl), bytes.filter((_value, index) => !ready[index]).map((value) => image(value).image_url));
    assert.equal(message.resources.length + message.images.length, 2);
    assert.equal(f.render(history).length, 1);
    // Use the actual Agent live projection with the same resource descriptors.
    const live = f.render({ events: [
      { action_id: 'live', type: 'started', payload: { sessionId: history.sessionId, seq: 0,
        messageId: 'alice', text: 'two pictures', resources: message.resources } },
      { action_id: 'live', type: 'progress', payload: { sessionId: history.sessionId, seq: 1, messageId: 'alice',
        event: { method: 'item/completed', params: { threadId: history.sessionId, item: { type: 'userMessage', id: 'native-a', clientId: 'alice',
          content: withCodexImageHashes([{ type: 'text', text: 'two pictures' }, ...bytes.map(image)]) } } } } },
    ] });
    assert.deepEqual(live.map(({ actor, resources, images }) => ({ actor, resources, images })), [{ actor: message.actor, resources: message.resources, images: message.images }]);
  });
}

test('native image.url data URLs display in attributed and unknown-ID gallery paths', (t) => {
  for (const known of [true, false]) {
    const f = fixture(t), visual = { type: 'image', url: image().image_url };
    f.append('native-a', 'alice', 'look', [visual], known ? 'native-a' : null);
    const messages = f.render(f.read());
    const displayed = messages.flatMap((message) => message.images ?? []);
    assert.equal(displayed.length, 1); assert.equal(displayed[0].dataUrl, visual.url);
    assert.equal(messages.find((message) => message.kind === 'user').actor.id, 'alice');
    if (!known) assert.equal(messages.find((message) => message.kind === 'image').actor, undefined);
  }
});

test('resources in one sender prompt cannot suppress another sender identical picture', (t) => {
  const f = fixture(t), file = f.resource();
  f.append('native-a', 'alice', 'same picture', [image()]);
  f.rows.at(-1).payload.item.content.push({ type: 'localImage', path: file });
  f.append('native-b', 'bob', 'same picture', [image()]);
  const messages = f.render(f.read());
  assert.deepEqual(messages.map((message) => [message.actor.id, message.resources.length, message.images.length]), [
    ['alice', 1, 0], ['bob', 0, 1],
  ]);
});

test('byte hashes are display-only, use actual bytes and do not trust caller digest claims', () => {
  const original = { ...image(), weaconImageSha256: 'a'.repeat(64) };
  const frozen = structuredClone(original);
  const [display] = withCodexImageHashes([original]);
  assert.deepEqual(original, frozen);
  assert.equal(display.weaconImageSha256, createHash('sha256').update('image').digest('hex'));
  const source = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('image').toString('base64') } };
  assert.equal(withCodexImageHashes([source])[0].weaconImageSha256, display.weaconImageSha256);
  assert.deepEqual(extractImages(withCodexImageHashes([source])), extractImages(withCodexImageHashes([image()])));
  const conflicting = { ...source, image_url: image('other picture').image_url };
  assert.equal(withCodexImageHashes([conflicting])[0].weaconImageSha256, display.weaconImageSha256,
    'digest follows the same source-precedence rule as the display parser');
  const oldAgent = extractImages([image()]);
  assert.equal(inlineImagesWithoutResources(oldAgent, [{ kind: 'image', sha256: display.weaconImageSha256 }]).length, 1,
    'missing digest is not proof that a particular native visual is represented by the resource');
});

test('unsupported MIME, malformed base64 and remote URLs are neither hashed nor displayed', (t) => {
  const invalid = [
    { type: 'image', url: 'https://example.test/private.png' },
    { type: 'input_image', image_url: 'http://127.0.0.1/private.png' },
    { type: 'image', url: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { type: 'image', url: 'data:text/html;base64,aGVsbG8=' },
    { type: 'input_image', image_url: 'data:image/png;base64,%%%' },
    { type: 'input_image', image_url: 'data:image/png;base64,a' },
    { type: 'image', url: 'data:image/png;base64,a=' },
    { type: 'image', url: 'data:image/png;base64,' },
    { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'PHN2Zz4=' } },
  ];
  assert.ok(withCodexImageHashes(invalid).every((visual) => visual.weaconImageSha256 === undefined));
  assert.deepEqual(extractImages(invalid), []);
  const f = fixture(t);
  f.append('native-a', 'alice', 'keep prompt', invalid);
  const [message] = f.render(f.read());
  assert.equal(message.text, 'keep prompt'); assert.deepEqual(message.images, []);
});

test('legacy text pairing cannot suppress a visual merely because its hash matches a resource', (t) => {
  const f = fixture(t), history = f.read();
  const digest = createHash('sha256').update('image').digest('hex');
  const messages = f.render({ events: [
    { action_id: 'legacy', type: 'started', payload: { seq: 0, sessionId: history.sessionId, text: 'look',
      resources: [{ resourceId: 'image-a', kind: 'image', sha256: digest }] } },
    { action_id: 'legacy', type: 'progress', payload: { seq: 1, sessionId: history.sessionId,
      event: { method: 'item/completed', params: { threadId: history.sessionId,
        item: { type: 'userMessage', id: 'some-native-id', text: 'look', content: withCodexImageHashes([image()]) } } } } },
  ] });
  assert.equal(messages.length, 1); assert.equal(messages[0].resources.length, 1);
  assert.equal(messages[0].images.length, 1);
});

for (const ready of [[true, true], [true, false], [false, false]]) for (const text of ['two pictures', '']) {
  test(`accepted steering receipt cannot revive stale resources ready=${ready.join(',')} imageOnly=${!text}`, (t) => {
    const f = fixture(t), bytes = ['image-a', 'image-b'];
    const files = bytes.map((value, index) => f.resource(f.chatId, true, value,
      index === 0 ? '33333333-3333-4333-8333-333333333333' : '55555555-5555-4555-8555-555555555555'));
    const cached = files.map((file) => {
      const { extension: _extension, ...descriptor } = JSON.parse(fs.readFileSync(file.replace(/\.png$/, '.meta.json'), 'utf8'));
      return descriptor;
    });
    files.forEach((file, index) => { if (!ready[index]) fs.unlinkSync(file.replace(/\.png$/, '.meta.json')); });
    f.append('native-a', 'alice', text, bytes.map(image));
    f.rows.at(-1).payload.item.content.push(...files.map((path) => ({ type: 'localImage', path })));
    const history = f.read();
    const receipt = { action_id: 'receipt', type: 'message-accepted', payload: {
      sessionId: history.sessionId, messageId: 'alice', nativeMessageId: 'native-a', text, resources: cached, mentions: [],
    } };
    for (const events of [[receipt, ...history.events], [...history.events, receipt]]) {
      const messages = f.render({ events });
      assert.equal(messages.length, 1); const [message] = messages;
      assert.equal(message.actor.id, 'alice'); assert.equal(message.text, text);
      assert.equal(message.nativeResourceSnapshot, true);
      assert.deepEqual(message.resources.map((resource) => resource.resourceId), cached.filter((_value, index) => ready[index]).map((resource) => resource.resourceId));
      assert.deepEqual(message.images.map((visual) => visual.dataUrl), bytes.filter((_value, index) => !ready[index]).map((value) => image(value).image_url));
      assert.equal(message.resources.length + message.images.length, 2);
    }
    const live = f.render({ events: [receipt, { action_id: 'live', type: 'progress', payload: { sessionId: history.sessionId, seq: 0,
      messageId: 'alice', event: { method: 'item/completed', params: { threadId: history.sessionId,
        item: { type: 'userMessage', id: 'native-a', clientId: 'alice', content: withCodexImageHashes([{ type: 'text', text }, ...bytes.map(image)]) } } } } }] });
    assert.equal(live.length, 1); assert.equal(live[0].nativeResourceSnapshot, false);
    assert.deepEqual(live[0].resources, cached); assert.equal(live[0].images.length, 0);
  });
}

test('accepted receipt keeps old-Agent images without digest and respects current partial resource snapshot', (t) => {
  const f = fixture(t), a = f.resource(), b = f.resource(f.chatId, true, 'other-image', '55555555-5555-4555-8555-555555555555');
  const cached = [a, b].map((file) => {
    const { extension: _extension, ...descriptor } = JSON.parse(fs.readFileSync(file.replace(/\.png$/, '.meta.json'), 'utf8'));
    return descriptor;
  });
  fs.unlinkSync(b.replace(/\.png$/, '.meta.json'));
  f.append('native-a', 'alice', 'look', [image(), image('other-image')]);
  f.rows.at(-1).payload.item.content.push({ type: 'localImage', path: a }, { type: 'localImage', path: b });
  const history = f.read();
  for (const event of history.events) {
    const item = event.payload.event?.params?.item;
    if (item) item.content = item.content.map(({ weaconImageSha256: _hash, ...part }) => part);
  }
  history.events.push({ type: 'message-accepted', payload: { messageId: 'alice', nativeMessageId: 'native-a',
    text: 'look', resources: cached, mentions: [] } });
  const [message] = f.render(history);
  assert.deepEqual(message.resources, [cached[0]]); assert.equal(message.images.length, 2);
});

test('accepted receipts preserve distinct actors sending identical pictures while one native resource expires', (t) => {
  const f = fixture(t), file = f.resource();
  const { extension: _extension, ...descriptor } = JSON.parse(fs.readFileSync(file.replace(/\.png$/, '.meta.json'), 'utf8'));
  f.append('native-a', 'alice', 'same', [image()]);
  f.rows.at(-1).payload.item.content.push({ type: 'localImage', path: file });
  f.append('native-b', 'bob', 'same', [image()]);
  const history = f.read();
  for (const [id, native] of [['alice', 'native-a'], ['bob', 'native-b']]) history.events.push({ type: 'message-accepted',
    payload: { messageId: id, nativeMessageId: native, text: 'same', resources: [descriptor], mentions: [] } });
  const messages = f.render(history);
  assert.deepEqual(messages.map((message) => [message.actor.id, message.resources.length, message.images.length]), [
    ['alice', 1, 0], ['bob', 0, 1],
  ]);
});

test('ordinary live started overlapping native history keeps one bubble and every picture through real mergeEvents', (t) => {
  for (const ready of [[true, true], [true, false], [false, false]]) for (const text of ['two pictures', '']) {
    for (const receipt of [false, true]) for (const reversed of [false, true]) {
      const f = fixture(t), bytes = ['image-a', 'image-b'];
      const files = bytes.map((value, index) => f.resource(f.chatId, true, value,
        index === 0 ? '33333333-3333-4333-8333-333333333333' : '55555555-5555-4555-8555-555555555555'));
      const cached = files.map((file) => {
        const { extension: _extension, ...descriptor } = JSON.parse(fs.readFileSync(file.replace(/\.png$/, '.meta.json'), 'utf8'));
        return descriptor;
      });
      files.forEach((file, index) => { if (!ready[index]) fs.unlinkSync(file.replace(/\.png$/, '.meta.json')); });
      f.append('native-a', 'alice', text, bytes.map(image));
      f.rows.at(-1).payload.item.content.push(...files.map((path) => ({ type: 'localImage', path })));
      const history = f.read(); history.events.forEach((event) => { event.created_at = '2026-10-29T00:00:01Z'; });
      const live = { action_id: 'live-run', type: 'started', created_at: '2026-10-29T00:00:00Z',
        payload: { seq: 0, sessionId: history.sessionId, messageId: 'alice', text, resources: cached } };
      if (receipt) history.events.push({ type: 'message-accepted', payload: { messageId: 'alice', nativeMessageId: 'native-a',
        sessionId: history.sessionId, text, resources: cached, mentions: [] } });
      const messages = reversed ? f.mergeAndRender(history.events, [live]) : f.mergeAndRender([live], history.events);
      assert.equal(messages.length, 1); const [message] = messages;
      assert.equal(message.actor.id, 'alice'); assert.equal(message.nativeResourceSnapshot, true);
      if (!receipt) assert.equal(message.actionId, 'live-run', 'keep the active action pending/Stop association');
      assert.deepEqual(message.resources, cached.filter((_value, index) => ready[index]));
      assert.deepEqual(message.images.map((visual) => visual.dataUrl), bytes.filter((_value, index) => !ready[index]).map((value) => image(value).image_url));
    }
  }
});

test('overlap cannot share resources across different native items with a reused client alias', (t) => {
  const f = fixture(t);
  const files = ['first', 'second'].map((value, index) => f.resource(f.chatId, true, value,
    index === 0 ? '33333333-3333-4333-8333-333333333333' : '55555555-5555-4555-8555-555555555555'));
  for (const [index, file] of files.entries()) {
    f.append(`native-${index}`, 'same-client', 'same prompt', [image(index === 0 ? 'first' : 'second')]);
    f.rows.at(-1).payload.item.content.push({ type: 'localImage', path: file });
  }
  const history = f.read(); history.events.forEach((event) => { event.created_at = '2026-10-29T00:00:01Z'; });
  const live = { action_id: 'live-run', type: 'started', created_at: '2026-10-29T00:00:00Z',
    payload: { seq: 0, sessionId: history.sessionId, messageId: 'same-client', text: 'same prompt', resources: [] } };
  const messages = f.mergeAndRender([live], history.events);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.resources[0].resourceId), files.map((file) => path.basename(file, '.png')));
});

test('overlap respects thread identity and never drops an unidentified ordinary started by text', (t) => {
  const f = fixture(t);
  f.append('native-a', 'alice', 'same prompt', [image()]);
  const history = f.read();
  for (const sessionId of [history.sessionId, 'another-thread']) {
    const live = { action_id: 'live-run', type: 'started', payload: { seq: 0, sessionId,
      ...(sessionId === 'another-thread' ? { messageId: 'alice' } : {}), text: 'same prompt', resources: [] } };
    const messages = f.mergeAndRender([live], history.events);
    assert.equal(messages.filter((message) => message.kind === 'user').length, 2);
  }
});

test('A overlap keeps B optimistic until B native; another sender C cannot confirm B by advancing total count', (t) => {
  for (const cText of [null, 'same request', 'different C request']) {
    const f = fixture(t), text = 'same request';
    f.append('native-a', 'alice', text, [image('A')]);
    const first = f.read(); first.events.forEach((event) => { event.created_at = '2026-10-30T00:00:01Z'; });
    const liveA = { action_id: 'alice-action', type: 'started', created_at: '2026-10-30T00:00:00Z',
      payload: { seq: 0, sessionId: first.sessionId, messageId: 'alice', text, resources: [] } };
    const aEvents = [liveA, ...first.events];
    const aView = f.render({ events: aEvents });
    assert.equal(aView.length, 1);
    assert.equal(pending.canonicalUserEventCount(f.project(aEvents)), 1);
    const fileB = f.resource(f.chatId, true, 'B');
    const { extension: _extension, ...resourceB } = JSON.parse(fs.readFileSync(fileB.replace(/\.png$/, '.meta.json'), 'utf8'));
    const localB = { action_id: 'bob', type: 'started', created_at: '2026-10-30T00:00:02Z',
      payload: { seq: 0, messageId: 'bob', text, resources: [resourceB], localSubmission: true, baselineUserCount: 1 } };
    const waiting = [{ requestId: 'bob', text, resources: [resourceB], baselineUserCount: 1, status: 'sending' }];
    let withoutB = aEvents;
    if (cText) {
      f.append('native-c', 'carol', cText, [image('C')]);
      const cHistory = f.read();
      cHistory.events.forEach((event) => { event.created_at = event.payload.messageId === 'carol' ? '2026-10-30T00:00:03Z' : '2026-10-30T00:00:01Z'; });
      withoutB = [liveA, ...cHistory.events];
    }
    const raw = f.project([...withoutB, localB]);
    assert.equal(pending.isConfirmedLocalSubmission(raw.at(-1), raw), false);
    const beforeB = f.render({ events: [...withoutB, localB] });
    assert.equal(beforeB.filter((message) => message.actor?.id === 'bob').length, 1);
    const historyView = f.render({ events: withoutB });
    assert.deepEqual(pending.reconcilePendingUsers(waiting, historyView), waiting);
    assert.equal(pending.confirmedPendingUser(waiting[0], historyView), false,
      'the history setEvents filter must retain B too');
    // No live started for B: exact client identity still hands off its picture.
    const nativeB = { action_id: 'bob-runtime', type: 'progress', created_at: '2026-10-30T00:00:04Z',
      payload: { seq: 1, sessionId: first.sessionId, messageId: 'bob', event: { method: 'item/completed',
        params: { threadId: first.sessionId, item: { id: 'native-b', clientId: 'bob', type: 'userMessage',
          content: withCodexImageHashes([{ type: 'text', text }, image('B')]) } } } } };
    const nativeView = f.render({ events: [...withoutB, localB, nativeB] });
    const bob = nativeView.filter((message) => message.actor?.id === 'bob');
    assert.equal(bob.length, 1); assert.deepEqual(bob[0].resources, [resourceB]); assert.equal(bob[0].images.length, 0);
    assert.deepEqual(pending.reconcilePendingUsers(waiting, nativeView), []);
    f.append('native-b', 'bob', text, [image('B')]);
    f.rows.at(-1).payload.item.content.push({ type: 'localImage', path: fileB });
    const refreshed = f.read();
    const afterRefresh = f.render({ events: [...refreshed.events, localB] });
    assert.equal(afterRefresh.filter((message) => message.actor?.id === 'bob').length, 1);
    assert.deepEqual(pending.reconcilePendingUsers(waiting, f.render(refreshed)), []);
  }
});

test('another sender accepted receipt is identified and cannot confirm ordinary B', (t) => {
  const f = fixture(t);
  f.append('native-a', 'alice', 'A', []);
  const history = f.read();
  const other = { type: 'message-accepted', payload: { messageId: 'carol', text: 'C', resources: [], mentions: [] } };
  const view = f.render({ events: [...history.events, other] });
  const waiting = [{ requestId: 'bob', baselineUserCount: 1, status: 'sending' }];
  assert.deepEqual(pending.reconcilePendingUsers(waiting, view), waiting);
  assert.deepEqual(view.at(-1).clientMessageIds, ['carol']);
});
