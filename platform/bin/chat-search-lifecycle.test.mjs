import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(path) {
  const exports = {};
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  new Function('exports', ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)(exports);
  return exports;
}
const { ChatSearchNavigationRequests } = load('../app/lib/chatSearchNavigation.ts');
const { ChatSearchWorkerClient } = load('../app/lib/chatSearchWorkerClient.ts');
const { projectChatSearchItems } = load('../app/lib/chatSearchProjection.ts');

test('completed or manually cancelled navigation cannot restart when its tool is regrouped', () => {
  const requests = new ChatSearchNavigationRequests();
  assert.equal(requests.canNavigate(1), true);
  requests.begin(1);
  assert.equal(requests.canNavigate(1), true, 'an in-flight request can resolve a new parent');
  requests.consume();
  assert.equal(requests.canNavigate(1), false, 'same request must not steal the viewport later');
  assert.equal(requests.canNavigate(2), true, 'explicit re-selection of the same message still works');
  requests.begin(2);
  requests.consume();
  assert.equal(requests.canNavigate(2), false);
});

function fixture() {
  const sent = [], received = [];
  let terminated = false;
  const transport = { postMessage(request) { sent.push(request); }, terminate() { terminated = true; } };
  const client = new ChatSearchWorkerClient(transport, (response) => received.push(response));
  const submit = (key, items = []) => client.submit({ key, items, query: key, mode: 'fuzzy', sources: ['user', 'agent'] });
  const respond = (index, results = []) => client.onMessage({ id: sent[index].id, key: sent[index].key, results });
  return { client, transport, sent, received, submit, respond, get terminated() { return terminated; } };
}

test('rapid SSE updates keep at most one active and the latest pending job', () => {
  const f = fixture();
  f.submit('needle', ['initial']);
  for (let i = 0; i < 100; i++) f.submit('needle', [i]);
  assert.equal(f.sent.length, 1);
  f.respond(0, ['initial match']);
  assert.equal(f.received.length, 1, 'same-query snapshots remain usable during continuous output');
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1].items, [99]);
  f.respond(1, ['latest match']);
  assert.equal(f.received.length, 2);
  assert.deepEqual(f.received[1].results, ['latest match']);
});

test('obsolete keywords or scopes cannot overwrite current results', () => {
  const f = fixture();
  f.submit('old-query'); f.submit('new-query');
  f.respond(0, ['stale']);
  assert.equal(f.received.length, 0);
  assert.equal(f.sent[1].key, 'new-query');
  f.respond(1, ['current']);
  assert.deepEqual(f.received[0].results, ['current']);
  f.client.onMessage({ id: f.sent[0].id, key: 'old-query', results: ['duplicate'] });
  assert.equal(f.received.length, 1);
});

test('closing or switching chats terminates work and ignores late responses', () => {
  const f = fixture();
  f.submit('needle'); f.submit('pending');
  f.client.dispose(); f.respond(0); f.submit('after close');
  assert.equal(f.terminated, true);
  assert.equal(f.received.length, 0);
  assert.equal(f.sent.length, 1);
});

test('Worker errors settle the current query rather than leaving a permanent spinner', () => {
  const f = fixture();
  f.transport.postMessage = () => { throw new Error('clone failed'); };
  f.submit('current');
  assert.equal(f.received.length, 1);
  assert.equal(f.received[0].key, 'current');
  assert.ok(f.received[0].error);
  f.submit('next');
  assert.equal(f.received[1].key, 'next');
  assert.ok(f.received[1].error);
});

test('projection sends only cloneable search fields and resolves live grouped targets', () => {
  const message = { key: 'tool', kind: 'activity', category: 'tool', title: 'Read', detail: 'needle',
    sourceItem: { callback() {}, image: 'large-image-payload' }, images: ['binary'], resources: ['large-payload'] };
  const grouped = projectChatSearchItems([{ key: 'operations:tool', type: 'operations', items: [{ key: 'tool', type: 'message', message }] }]);
  assert.equal(grouped.targets.get('tool'), 'operations:tool');
  const cloned = structuredClone(grouped.items);
  assert.equal(cloned[0].items[0].message.detail, 'needle');
  assert.ok(!('sourceItem' in cloned[0].items[0].message));
  assert.ok(!('resources' in cloned[0].items[0].message));
  const pending = projectChatSearchItems([{ key: 'pending', type: 'message', pending: true, message: { key: 'pending', kind: 'user', text: 'draft' } }]);
  assert.equal(pending.targets.size, 0);
});

test('manual detail overrides survive remount and remain independent from the outer bubble', () => {
  let local = null;
  const jsx = (type, props) => ({ type, props });
  const react = {
    createContext(value) { const context = { current: value }; context.Provider = { context }; return context; },
    useContext: (context) => context.current,
    useState(initial) { local ??= initial; return [local, (next) => { local = next; }]; },
  };
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL('../app/components/ChatSearchContext.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('exports', 'require', code)(exports, (name) => name === 'react' ? react : { jsx, jsxs: jsx });
  const manual = new Map();
  exports.ChatSearchExpansionContext.current = { manualDisclosures: manual, setDisclosure: (key, expanded) => manual.set(key, expanded) };
  const select = (requestId) => {
    exports.ChatSearchContext.current = { id: 'tool-id', rowKey: 'group', requestId };
    const tree = exports.ChatSearchTarget({ id: 'tool-id', children: null });
    tree.type.context.current = tree.props.value;
  };
  select(1);
  let [expanded, setExpanded] = exports.useChatSearchDisclosure('tool');
  assert.equal(expanded, true);
  setExpanded(false);
  local = null; // The virtual row was unmounted and recreated.
  [expanded] = exports.useChatSearchDisclosure('tool');
  assert.equal(expanded, false);
  local = null;
  [expanded] = exports.useChatSearchDisclosure('bubble');
  assert.equal(expanded, true, 'closing tool details must not close the entire message');
  manual.clear(); select(2); local = null;
  [expanded] = exports.useChatSearchDisclosure('tool');
  assert.equal(expanded, true, 'a new explicit selection can expand the details again');
});
