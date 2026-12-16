import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function load(file, modules = {}, globals = {}) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', 'window', 'document', 'Date', compiled)(
    exports, (name) => modules[name] ?? {}, globals.window, globals.document, globals.Date ?? Date,
  );
  return exports;
}

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node || typeof node !== 'object') return null;
  return predicate(node) ? node : find(node.props?.children, predicate);
}

function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  return typeof node === 'object' && node ? text(node.props?.children) : String(node ?? '');
}

// Execute the real view's hooks and event handlers with deterministic API/clock
// inputs. Child components stay inert: no Provider process, browser or DB needed.
function fixture({ mobile = false, initialTeam = 1, linkedTeam, scopeReady = true, secondFeatureChat = false,
  storage = new Map(), userId = 'owner', role = 'member', onDelete = async () => {},
  initialUrl = '/requirements?requirement=1', botChat = false, canContinue, resourceProvider = 'codex' } = {}) {
  const slots = [];
  const requestedTeams = [];
  const requestedRequirements = [];
  const notifications = { chatCompletions: [] };
  const openedRightPanels = [];
  let index = 0, dirty = true, tree, paneTree, header, url = initialUrl, clock = 0;
  let remoteRunState = 'idle', remoteStatus = 'in_progress';
  let resourceChatCount = 0;
  let unopenedRunning = false;
  let summaryResponse = null;
  let detailFails = false;
  let detailResponse = null;
  const effects = [];
  const listeners = new Map();
  const intervals = new Map();
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const memo = (fn, deps) => {
    const i = index++;
    if (!slots[i] || !sameDeps(slots[i].deps, deps)) slots[i] = { deps, value: fn() };
    return slots[i].value;
  };
  const hooks = {
    useState(initial) {
      const i = index++;
      if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial };
      slots[i].set ??= (next) => {
        const value = typeof next === 'function' ? next(slots[i].value) : next;
        if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true; }
      };
      return [slots[i].value, slots[i].set];
    },
    useRef: (initial) => memo(() => ({ current: initial }), []),
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
    useEffect(fn, deps) {
      const i = index++;
      if (slots[i] && sameDeps(slots[i].deps, deps)) return;
      const previous = slots[i];
      slots[i] = { deps };
      effects.push(() => { previous?.cleanup?.(); slots[i].cleanup = fn(); });
    },
  };
  const window = {
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    setInterval(fn, delay) { const id = Math.max(0, ...intervals.keys()) + 1; intervals.set(id, { fn, delay }); return id; },
    clearInterval(id) { intervals.delete(id); },
    addEventListener(event, fn) { listeners.set(event, fn); },
    removeEventListener(event, fn) { if (listeners.get(event) === fn) listeners.delete(event); },
  };
  const document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  const task = (requirementId = 1) => {
    const first = requirementId === 1;
    const taskId = first ? 'task' : 'second-task';
    return {
      task_id: taskId, requirement_id: requirementId, owner_sso_id: 'owner', repos: [],
      chats: [{ chat_id: first ? 'chat' : 'second-chat', task_id: taskId, title: first ? '需求对话' : '需求B分析对话',
        chat_kind: 'feature-chat', provider: 'codex', created_at: '2026-10-16',
        running: remoteRunState === 'idle' ? 0 : 1, run_state: remoteRunState,
        status: remoteStatus, settings_json: { featureInitialization: { status: 'ready' } } },
        ...Array.from({ length: first ? resourceChatCount : 0 }, (_, i) => ({ chat_id: `resource-${i}`, task_id: taskId,
          chat_kind: 'task-chat', provider: resourceProvider, can_continue: i === 0 && canContinue,
          run_state: remoteRunState, running: Number(remoteRunState === 'running') })),
        ...(first && botChat ? [{ chat_id: 'bot-agent-chat', task_id: taskId, chat_kind: 'agent-chat', title: '群聊 Bot',
          provider: resourceProvider, session_id: 'bot-session', can_continue: canContinue, run_state: remoteRunState,
          running: Number(remoteRunState === 'running') }] : [])],
    };
  };
  const router = { replace(next) { if (url !== next) { url = next; dirty = true; } } };
  const team = { scope: initialTeam ? { kind: 'team', teamId: initialTeam } : { kind: 'personal' }, scopeReady, selectedTeam: { name: '团队', my_role: role }, user: { id: userId }, selectScope(next) { team.scope = next; dirty = true; } };
  const confirmations = [], errors = [];
  const app = { message: { error(error) { errors.push(error); }, success() {} }, modal: { confirm(dialog) { confirmations.push(dialog); } } };
  const form = {};
  function Workspace() {}
  function Panel() {}
  function CompletionIndicator() {}
  const jsx = (type, props) => ({ type, props });
  const requirementPanel = load('app/components/RequirementSidePanel.tsx', {
    react: { useMemo: (fn) => fn() },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    './ConversationListPanel': { ConversationListPanel: 'conversation-list' },
  });
  const runState = load('app/tasks-chat-run-state.ts', {}, { Date: { now: () => clock } });
  const teamApi = {
    deleteRequirement: onDelete,
    listRequirements: async (teamId) => {
      requestedTeams.push(teamId);
      if (summaryResponse) { const response = summaryResponse; summaryResponse = null; return response; }
      return [{ id: 1, team_id: teamId, name: '需求A', chat_count: 1, has_running_chat: remoteRunState === 'running' },
        { id: 2, team_id: teamId, name: '需求B', chat_count: 25, has_running_chat: unopenedRunning }];
    },
    getCollaborationConfig: async () => ({ requirement_association_fields: [] }),
    listRequirementTasks: async (_team, id) => {
      requestedRequirements.push(id);
      if (detailResponse) { const response = detailResponse; detailResponse = null; return response; }
      if (detailFails) throw new Error('detail API unavailable');
      return id === 1 || secondFeatureChat ? [task(id)] : [];
    },
  };
  const polling = load('app/lib/useKeyedPollingRefresh.ts', { react: hooks,
    './serializedRefresh': load('app/lib/serializedRefresh.ts') }, { window });
  const activity = load('app/lib/useRequirementActivity.ts', { react: hooks, './teamApi': { teamApi }, './useKeyedPollingRefresh': polling });
  const notificationStore = load('app/lib/notificationStore.ts', {
    './basePath': {}, './devboxChatGroups': load('app/lib/devboxChatGroups.ts'),
  });
  const listPane = load('app/components/RequirementListPane.tsx', {
    react: hooks, 'react/jsx-runtime': { jsx, jsxs: jsx }, './ResizeHandle': { ResizeHandle: 'resize-handle' },
    '@/theme/tokens': { space: { 4: 16 } },
  }, { window });
  const view = load('app/requirements-view.tsx', {
    react: hooks,
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'next/navigation': { useRouter: () => router, useSearchParams: () => new URLSearchParams(url.split('?')[1]) },
    antd: { App: { useApp: () => app }, Empty: {}, Form: { useForm: () => [form] }, Input: { TextArea: 'textarea' }, Typography: { Text: 'text' } },
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
    '@/theme/tokens': { getSemantic: () => ({}), space: [], radius: {}, typography: { fontSize: {} } },
    './(shell)/ShellContext': { useShellHeader(value) { header = value; } },
    './(shell)/TeamSpaceContext': { useTeamSpace: () => team },
    './lib/useIsMobile': { useIsMobile: () => mobile },
    './lib/teamApi': { teamApi },
    './lib/rightPanelPreferences': { readRightPanelTab: () => 'file', requestRightPanel: (tab) => openedRightPanels.push(tab) },
    './lib/NotificationContext': { useNotifications: () => notifications },
    './lib/notificationStore': notificationStore,
    './lib/useRequirementActivity': activity,
    './lib/useRequirementPins': load('app/lib/useRequirementPins.ts', { react: hooks }, { window }),
    './components/RequirementListPane': listPane,
    './components/CompletionIndicator': { CompletionIndicator },
    './components/RequirementSidePanel': requirementPanel,
    './components/ConversationHistoryPreview': { __esModule: true, default: 'conversation-history' },
    './tasks-chat-run-state': runState,
    './components/RequirementWorkspace': { RequirementWorkspace: Workspace },
    './tasks-claude-chat-panel': { __esModule: true, default: 'claude-panel' },
    './tasks-app-server-chat-panel': { __esModule: true, default: Panel },
  }, { window, document }).default;
  const api = {
    async flush() {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (dirty) {
          dirty = false;
          index = 0;
          tree = view(linkedTeam ? { initialRequirementId: 1, initialRequirementTeamId: linkedTeam } : {});
          const pane = find(tree, (node) => node.type === listPane.RequirementListPane);
          paneTree = pane ? listPane.RequirementListPane(pane.props) : null;
        }
        for (const effect of effects.splice(0)) effect();
        await new Promise(setImmediate);
        if (!dirty && effects.length === 0) return;
      }
      throw new Error('view did not settle');
    },
    requestedTeams,
    requestedRequirements,
    confirmations,
    errors,
    handle: () => find(paneTree, (node) => node.type === 'resize-handle')?.props,
    details: () => header.rightPanel.props.details.props,
    firstName: () => text(find(tree, (node) => node.type === 'button' && node.props['aria-expanded'] !== undefined)),
    menu(name) {
      const context = find(tree, (node) => node.props?.trigger?.[0] === 'contextMenu' && find(node.props.children,
        (child) => child.type === 'text' && child.props.strong && text(child) === name));
      const more = find(context, (node) => node.props?.trigger?.[0] === 'click');
      assert.equal(context.props.menu, more.props.menu);
      return more.props.menu;
    },
    action(name, key) {
      let stopped = false;
      api.menu(name).onClick({ key, domEvent: { stopPropagation() { stopped = true; } } });
      assert.ok(stopped);
    },
    openedRightPanels,
    url: () => url,
    requirementConversations: () => requirementPanel.RequirementConversations(header.rightPanel.props.conversations.props).props,
    scope: () => team.scope,
    ready() { team.scopeReady = true; dirty = true; },
    selectScope(next) { team.selectScope(next); },
    workspace: () => find(tree, (node) => node.type === Workspace).props,
    panel: () => find(tree, (node) => node.type === Panel)?.props,
    main: () => find(tree, (node) => node.type === 'main').props,
    row: (name) => find(tree, (node) => node.type === 'div' && node.props.onClick && find(node.props.children,
      (child) => child.type === 'text' && child.props.strong && text(child) === name)).props,
    chatRow: (title) => find(tree, (node) => node.type === 'div' && node.props.onClick && find(node.props.children,
      (child) => child.type === 'text' && !child.props.strong && text(child) === title))?.props,
    count: (name) => find(tree, (node) => node.props?.['aria-label'] === `${name}的对话数量`).props.children,
    running: (name) => Boolean(find(api.row(name).children, (node) => node.props?.['aria-label'] === '有对话正在运行')),
    unread: (name) => find(api.row(name).children, (node) => node.type === CompletionIndicator).props.unread,
    chatUnread: () => Boolean(find(tree, (node) => node.type === CompletionIndicator && node.props.unread && node.props.children === null)),
    completions(rows) { notifications.chatCompletions = rows; dirty = true; },
    unopenedRunning(value) { unopenedRunning = value; },
    pollSummary: () => [...intervals.values()].find((timer) => timer.delay === 5_000).fn(),
    holdSummary() {
      let resolve, reject;
      summaryResponse = new Promise((done, fail) => { resolve = done; reject = fail; });
      return { resolve, reject };
    },
    focus: () => listeners.get('focus')(),
    poll: () => [...intervals.values()].find((timer) => timer.delay === 10_000).fn(),
    remote(state, status = remoteStatus) { remoteRunState = state; remoteStatus = status; },
    resources(count) { resourceChatCount = count; },
    failDetails(value) { detailFails = value; },
    holdDetails() {
      let resolve;
      detailResponse = new Promise((done) => { resolve = done; });
      return { resolve: () => resolve([task()]) };
    },
    advance(ms) { clock += ms; },
    async openChat() { const current = api.workspace().tasks[0]; api.workspace().onSelect({ task: current, chat: current.chats[0] }); await api.flush(); },
  };
  return api;
}

test('a Bot Agent Chat stays selected across requirement preview deep links and refresh', async () => {
  for (const parameter of ['resourceChat', 'chat']) {
    const f = fixture({ initialUrl: `/requirements?requirement=1&${parameter}=bot-agent-chat`, botChat: true });
    await f.flush();
    assert.equal(f.url(), '/requirements?requirement=1&resourceChat=bot-agent-chat');
    const conversations = f.requirementConversations();
    assert.deepEqual(conversations.chats.map((item) => item.chatId), ['bot-agent-chat']);
    assert.equal(conversations.selectedChatId, 'bot-agent-chat');
    assert.equal(conversations.preview.props.chatId, 'bot-agent-chat');
    assert.equal(conversations.preview.props.sessionId, 'bot-session');
    assert.deepEqual(f.openedRightPanels, ['file']);
    f.poll();
    await f.flush();
    assert.equal(f.requirementConversations().selectedChatId, 'bot-agent-chat');
    assert.deepEqual(f.openedRightPanels, ['file']);
  }
});

test('owned Task and Agent chats use live Task panels and reconcile local transitions with the drawer list', async () => {
  const f = fixture({ userId: 'chat-owner', botChat: true, canContinue: true,
    initialUrl: '/requirements?requirement=1&resourceChat=bot-agent-chat' });
  f.resources(2);
  await f.flush();
  const drawer = f.requirementConversations;
  const panel = drawer().preview.props;
  assert.equal(panel.providerName, 'Codex');
  assert.equal(panel.taskId, 'task');
  assert.equal(panel.sessionId, 'bot-session');
  assert.ok(!panel.readOnly && !panel.historyPreview);
  panel.onTitleChange('bot-agent-chat', '新的标题');
  await f.flush();
  assert.equal(drawer().chats.at(-1).title, '新的标题');
  panel.onRunningChange('bot-agent-chat', true);
  await f.flush();
  assert.equal(drawer().preview.props.initialRunning, true);
  assert.equal(drawer().chats.at(-1).runState, 'running');
  assert.equal(drawer().chats[0].runState, 'idle');
  f.poll();
  await f.flush();
  assert.equal(drawer().preview.props.initialRunState, 'running', 'an older idle report cannot erase a send');
  drawer().preview.props.onRunningChange('bot-agent-chat', false);
  await f.flush();
  assert.equal(drawer().chats.at(-1).runState, 'idle');
  drawer().onSelectChat(drawer().chats[0]);
  await f.flush();
  assert.equal(drawer().preview.props.providerName, 'Codex');
  assert.equal(drawer().preview.props.chatId, 'resource-0');
  drawer().onSelectChat(drawer().chats[1]);
  await f.flush();
  assert.equal(drawer().preview.type, 'conversation-history');
  assert.equal(drawer().preview.props.onRunningChange, undefined);
  f.remote('stale');
  f.poll();
  await f.flush();
  assert.equal(drawer().chats[1].runState, 'stale');
  assert.equal(drawer().preview.props.initialRunState, 'stale');
  drawer().onBack();
  await f.flush();
  assert.equal(drawer().selectedChatId, null);
  assert.equal(f.url(), '/requirements?requirement=1');
});

test('opening a newly created drawer Chat never overrides a later selection', async () => {
  const f = fixture({ botChat: true, canContinue: true, initialUrl: '/requirements?requirement=1&resourceChat=bot-agent-chat' });
  f.resources(1);
  await f.flush();
  const drawer = f.requirementConversations;
  const details = f.holdDetails();
  const created = drawer().preview.props.onChatCreated('resource-1');
  drawer().onSelectChat(drawer().chats[0]);
  await f.flush();
  f.resources(2);
  details.resolve();
  await created;
  await f.flush();
  assert.equal(drawer().selectedChatId, 'resource-0');
  await drawer().preview.props.onChatCreated('resource-1');
  await f.flush();
  assert.equal(drawer().selectedChatId, 'resource-1');
  assert.equal(drawer().preview.type, 'conversation-history');
});

test('Claude drawer stays read-only for an observer, non-owner or old response, even under an owned Task', async () => {
  for (const [role, canContinue, expected] of [
    ['member', true, 'claude-panel'], ['observer', true, 'conversation-history'],
    ['member', false, 'conversation-history'], ['member', undefined, 'conversation-history'],
  ]) {
    const f = fixture({ role, canContinue, resourceProvider: 'claude-code',
      initialUrl: '/requirements?requirement=1&resourceChat=resource-0' });
    f.resources(1);
    f.remote('running');
    await f.flush();
    const { preview, chats } = f.requirementConversations();
    assert.equal(preview.type, expected);
    assert.equal(preview.props.initialRunning, true);
    assert.equal(chats[0].runState, 'running');
  }
});

test('failed detail refreshes fall back to current summaries for both running and idle requirements', async () => {
  for (const previous of ['idle', 'running']) {
    const f = fixture();
    await f.flush();
    f.remote(previous);
    f.poll();
    await f.flush();
    f.failDetails(true);
    const next = previous === 'idle' ? 'running' : 'idle';
    f.remote(next);
    f.poll();
    f.pollSummary();
    await f.flush();
    assert.equal(f.running('需求A'), next === 'running');
    f.failDetails(false);
    const pending = f.holdDetails();
    f.poll();
    await f.flush();
    assert.equal(f.running('需求A'), next === 'running', 'retrying must not restore the failed cache');
    pending.resolve();
    await f.flush();
    assert.equal(f.running('需求A'), next === 'running', 'detail recovery keeps the current state');
  }
});

test('late summaries cannot undo newer chat additions or deletions but still update other requirements', async () => {
  const f = fixture();
  await f.flush();
  for (const [resources, oldCount] of [[2, 1], [0, 3]]) {
    const pending = f.holdSummary();
    f.pollSummary();
    await f.flush();
    f.resources(resources);
    f.poll();
    await f.flush();
    assert.equal(f.count('需求A'), resources + 1);
    pending.resolve([{ id: 1, team_id: 1, chat_count: oldCount, has_running_chat: false },
      { id: 2, team_id: 1, chat_count: 26, has_running_chat: true }]);
    await f.flush();
    assert.equal(f.count('需求A'), resources + 1, 'the newer detail count must win');
    assert.equal(f.count('需求B'), 26);
    assert.equal(f.running('需求B'), true);
  }
  f.pollSummary();
  await f.flush();
  assert.equal(f.count('需求B'), 25, 'subsequent fresh summaries still apply');
});

test('running markers reach the requirement immediately and collapsed requirements refresh without loading chats', async () => {
  const f = fixture();
  await f.flush();
  assert.equal(f.running('需求A'), false);
  await f.openChat();
  f.panel().onRunningChange('chat', true);
  await f.flush();
  assert.equal(f.running('需求A'), true);
  f.remote('idle');
  f.poll();
  await f.flush();
  assert.equal(f.running('需求A'), true, 'a stale heartbeat cannot erase the local running marker');
  f.panel().onRunningChange('chat', false);
  await f.flush();
  assert.equal(f.running('需求A'), false);
  f.unopenedRunning(true);
  f.pollSummary();
  await f.flush();
  assert.equal(f.running('需求B'), true);
  assert(f.requestedRequirements.every((id) => id === 1), 'collapsed requirements use a batch summary');
  f.unopenedRunning(false);
  f.pollSummary();
  await f.flush();
  assert.equal(f.running('需求B'), false);
});

test('analysis chats can stay visible under multiple requirements and collapse independently', async () => {
  const f = fixture({ secondFeatureChat: true });
  await f.flush();
  assert.ok(f.chatRow('需求对话'));
  assert.equal(f.chatRow('需求B分析对话'), undefined);

  f.row('需求B').onClick();
  await f.flush();
  assert.ok(f.chatRow('需求对话'));
  assert.ok(f.chatRow('需求B分析对话'));
  assert.equal(f.workspace().requirement.id, 2);

  const beforePoll = f.requestedRequirements.length;
  f.poll();
  await f.flush();
  assert.deepEqual(f.requestedRequirements.slice(beforePoll), [1, 2]);

  f.chatRow('需求对话').onClick();
  await f.flush();
  assert.equal(f.panel().chatId, 'chat');
  assert.ok(f.chatRow('需求B分析对话'));

  f.row('需求B').onClick();
  await f.flush();
  assert.ok(f.chatRow('需求对话'));
  assert.equal(f.chatRow('需求B分析对话'), undefined);

  f.chatRow('需求对话').onClick();
  await f.flush();
  const afterCollapse = f.requestedRequirements.length;
  f.poll();
  await f.flush();
  assert.deepEqual(f.requestedRequirements.slice(afterCollapse), [1]);
});

test('unread completions cascade to requirements and clear only when their last child is read', async () => {
  const f = fixture();
  await f.flush();
  f.completions([{ chatId: 'chat', requirementId: 1 }, { chatId: 'resource', requirementId: 1 }, { chatId: 'unopened', requirementId: 2 }]);
  await f.flush();
  assert.equal(f.chatUnread(), true);
  assert.equal(f.unread('需求A'), true);
  assert.equal(f.unread('需求B'), true, 'unopened requirements do not depend on loaded children');
  f.completions([{ chatId: 'resource', requirementId: 1 }, { chatId: 'unopened', requirementId: 2 }]);
  await f.flush();
  assert.equal(f.chatUnread(), false);
  assert.equal(f.unread('需求A'), true, 'a resource chat also keeps the requirement unread');
  f.completions([{ chatId: 'unopened', requirementId: 2 }]);
  await f.flush();
  assert.equal(f.unread('需求A'), false);
  assert.equal(f.unread('需求B'), true);
});

test('summary polling preserves state after failure and ignores responses from a previous team', async () => {
  const f = fixture();
  await f.flush();
  f.unopenedRunning(true);
  f.pollSummary();
  await f.flush();
  const failed = f.holdSummary();
  f.pollSummary();
  await f.flush();
  failed.reject(new Error('temporary failure'));
  await f.flush();
  assert.equal(f.running('需求B'), true);
  const stale = f.holdSummary();
  f.pollSummary();
  await f.flush();
  f.selectScope({ kind: 'team', teamId: 2 });
  await f.flush();
  stale.resolve([{ id: 2, team_id: 1, chat_count: 999, has_running_chat: false }]);
  await f.flush();
  assert.equal(f.count('需求B'), 25);
  assert.equal(f.running('需求B'), true);
});

test('requirement counts include unopened requirements, zero chats, and refreshed task chats', async () => {
  const f = fixture();
  await f.flush();
  assert.equal(f.count('需求A'), 1);
  assert.equal(f.count('需求B'), 25, 'collapsed requirements show the server count before loading tasks');
  f.resources(2);
  f.poll();
  await f.flush();
  assert.equal(f.count('需求A'), 3, 'both feature and task chats are counted');
  f.resources(0);
  f.poll();
  await f.flush();
  assert.equal(f.count('需求A'), 1, 'removed chats no longer contribute');
  f.row('需求B').onClick();
  await f.flush();
  assert.equal(f.count('需求B'), 0, 'an empty requirement displays zero');
});

test('requirement polling preserves local start/finish while accepting business status updates', async () => {
  const f = fixture();
  await f.flush();
  await f.openChat();
  f.panel().onRunningChange('chat', true);
  await f.flush();
  f.remote('idle', 'in_review');
  f.focus();
  await f.flush();
  assert.equal(f.panel().initialRunState, 'running', 'a stale idle heartbeat must not stop the active turn');
  assert.equal(f.workspace().tasks[0].chats[0].status, 'in_review', 'business status still updates independently');
  f.remote('running');
  f.poll();
  await f.flush();
  f.panel().onRunningChange('chat', false);
  await f.flush();
  f.poll();
  await f.flush();
  assert.equal(f.panel().initialRunState, 'idle', 'a stale active heartbeat must not restart the finished turn');
});

test('a successful board status change updates requirement metadata without changing execution state', async () => {
  const f = fixture();
  await f.flush();
  f.workspace().onStatusChanged('chat', 'done');
  await f.flush();
  const chat = f.workspace().tasks[0].chats[0];
  assert.equal(chat.status, 'done');
  assert.equal(chat.running, false);
  assert.equal(chat.run_state, 'idle');
});

test('requirement polling eventually accepts heartbeat state when a terminal event was lost', async () => {
  const f = fixture();
  await f.flush();
  await f.openChat();
  f.panel().onRunningChange('chat', true);
  await f.flush();
  f.advance(15_001);
  f.poll();
  await f.flush();
  assert.equal(f.panel().initialRunState, 'idle');
});

test('mobile list can reopen the current requirement even when it has no feature chats', async () => {
  const f = fixture({ mobile: true });
  await f.flush();
  f.row('需求B').onClick();
  await f.flush();
  assert.deepEqual(f.workspace().tasks, []);
  f.workspace().onShowList();
  await f.flush();
  assert.equal(f.main().style.display, 'none');
  f.row('需求B').onClick();
  await f.flush();
  assert.notEqual(f.main().style.display, 'none');
  assert.equal(f.workspace().requirement.id, 2);
  assert.equal(f.panel(), undefined);
});


test('requirement deep links wait for restored scope, select their own team and preserve later user choices', async () => {
  const f = fixture({ initialTeam: null, linkedTeam: 2, scopeReady: false });
  await f.flush();
  assert.deepEqual(f.requestedTeams, []);
  f.ready();
  await f.flush();
  assert.deepEqual(f.scope(), { kind: 'team', teamId: 2 });
  assert.equal(f.workspace().requirement.id, 1);
  assert(f.requestedTeams.every((teamId) => teamId === 2));
  f.selectScope({ kind: 'team', teamId: 3 });
  await f.flush();
  assert.deepEqual(f.scope(), { kind: 'team', teamId: 3 }, 'a consumed deep link must not override a later manual team selection');
});

test('the desktop splitter clamps, persists completed drags, cancels previews and resets', async () => {
  const storage = new Map();
  const f = fixture({ storage });
  await f.flush();
  const event = (clientX) => ({ button: 0, pointerId: 1, clientX, preventDefault() {}, currentTarget: { setPointerCapture() {} } });
  assert.equal(f.handle().value, 340);
  f.handle().onPointerDown(event(339));
  f.handle().onPointerMove(event(1000));
  await f.flush();
  assert.equal(f.handle().value, 560);
  f.handle().onPointerCancel(event(1000));
  await f.flush();
  assert.equal(f.handle().value, 340);
  f.handle().onPointerDown(event(339));
  f.handle().onPointerUp(event(459));
  await f.flush();
  assert.equal(f.handle().value, 460);
  const reload = fixture({ storage });
  await reload.flush();
  assert.equal(reload.handle().value, 460);
  for (const [key, value] of [['ArrowRight', 476], ['Home', 260], ['ArrowLeft', 260], ['End', 560]]) {
    reload.handle().onKeyDown({ key, preventDefault() {} });
    await reload.flush();
    assert.equal(reload.handle().value, value);
  }
  reload.handle().onReset();
  await reload.flush();
  assert.equal(reload.handle().value, 340);
  const mobile = fixture({ mobile: true, storage });
  await mobile.flush();
  assert.equal(mobile.handle(), undefined);
});

test('pinning during the first detail request leaves the initial selection intact', async () => {
  const f = fixture({ initialUrl: '/requirements' });
  const details = f.holdDetails();
  await f.flush();
  f.action('需求B', 'pin');
  await f.flush();
  assert.equal(f.firstName(), '需求B');
  assert.equal(f.workspace().requirement.id, 1);
  details.resolve();
  await f.flush();
  assert.equal(f.url(), '/requirements?requirement=1');
});

test('both requirement menus pin locally without opening a row, and stay scoped to user and team', async () => {
  const storage = new Map();
  const f = fixture({ storage });
  await f.flush();
  await f.openChat();
  const before = f.url();
  f.action('需求B', 'pin');
  await f.flush();
  assert.equal(f.firstName(), '需求B');
  assert.equal(f.menu('需求B').items[0].label, '取消置顶');
  assert.equal(f.url(), before);
  assert.equal(f.panel().chatId, 'chat');
  f.pollSummary();
  await f.flush();
  assert.equal(f.firstName(), '需求B');
  assert.ok(f.requestedRequirements.every((id) => id === 1));
  for (const [userId, initialTeam, expected] of [['owner', 1, '需求B'], ['other', 1, '需求A'], ['owner', 2, '需求A']]) {
    const reload = fixture({ storage, userId, initialTeam });
    await reload.flush();
    assert.equal(reload.firstName(), expected);
    assert.equal(reload.workspace().requirement.id, 1, 'the explicit deep link wins over pins');
  }
  f.action('需求A', 'pin');
  await f.flush();
  assert.equal(f.firstName(), '需求A');
  f.action('需求A', 'pin');
  await f.flush();
  assert.equal(f.firstName(), '需求B');
  f.action('需求B', 'pin');
  await f.flush();
  assert.equal(f.firstName(), '需求A');
});

test('deleting a different requirement keeps the open chat and clears the removed pin', async () => {
  const storage = new Map(), calls = [];
  const f = fixture({ storage, onDelete: async (...args) => calls.push(args) });
  await f.flush();
  await f.openChat();
  const before = f.url();
  f.action('需求B', 'pin');
  await f.flush();
  f.action('需求B', 'delete');
  assert.deepEqual(calls, []);
  assert.match(f.confirmations[0].content, /需求B/);
  await f.confirmations[0].onOk();
  await f.flush();
  assert.deepEqual(calls, [[1, 2]]);
  assert.equal(f.url(), before);
  assert.equal(f.panel().chatId, 'chat');
  assert.equal(f.firstName(), '需求A');
  assert.deepEqual([...storage.values()], ['[]']);
});

test('details and row deletion keep the current tab but discard obsolete requirement and chat links', async () => {
  const f = fixture({ initialUrl: '/requirements?requirement=1&view=work&chat=chat&resourceChat=bot-agent-chat', botChat: true });
  await f.flush();
  f.details().onDelete(f.workspace().requirement);
  await f.confirmations[0].onOk();
  await f.flush();
  assert.equal(f.url(), '/requirements?requirement=2&view=work');
  assert.equal(f.workspace().requirement.id, 2);
  assert.equal(f.panel(), undefined);
  assert.equal(f.requirementConversations().selectedChatId, null);
  f.action('需求B', 'delete');
  await f.confirmations[1].onOk();
  await f.flush();
  assert.equal(f.url(), '/requirements?view=work');
  assert.equal(f.firstName(), '');
});

test('observers cannot delete, and a failed or superseded delete does not remove visible rows', async () => {
  const observer = fixture({ role: 'observer' });
  await observer.flush();
  assert.equal(observer.menu('需求A').items.find(({ key }) => key === 'delete').disabled, true);
  observer.action('需求A', 'delete');
  assert.equal(observer.confirmations.length, 0);

  const failed = fixture({ onDelete: async () => { throw new Error('删除失败'); } });
  await failed.flush();
  failed.action('需求A', 'delete');
  await failed.confirmations[0].onOk();
  await failed.flush();
  assert.deepEqual(failed.errors, ['删除失败']);
  assert.equal(failed.workspace().requirement.id, 1);

  let resolve;
  const switched = fixture({ onDelete: () => new Promise((done) => { resolve = done; }) });
  await switched.flush();
  switched.action('需求A', 'delete');
  const response = switched.confirmations[0].onOk();
  switched.selectScope({ kind: 'team', teamId: 2 });
  await switched.flush();
  resolve();
  await response;
  await switched.flush();
  assert.equal(switched.workspace().requirement.team_id, 2);
  assert.equal(switched.firstName(), '需求A');
});
