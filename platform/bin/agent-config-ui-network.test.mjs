import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, harness, nodes, settle, textOf } from './agent-config-ui-harness.mjs';

const agent = (id, name, properties = {}) => ({
  id, name, readonly: false, scope: 'personal', sourceName: null, defaultProvider: 'claude-code',
  version: `v${id}`, revision: 1, agentsMd: `# ${name}`, skills: [], updatedAt: '2026-11-27T00:00:00.000Z', ...properties,
});
const personalApi = '/weacon/api/user/agent-configs';
const teamApi = (teamId) => `/weacon/api/teams/${teamId}/agent-configs`;
const summaryUrl = (api) => `${api}?view=summary`;
const summaryResponse = (agents) => Response.json({
  ok: true,
  agents: agents.map(({ id, scope, teamId, name, defaultProvider, updatedAt, updatedBy, revision, readonly, sourceName }) =>
    ({ id, scope, teamId, name, defaultProvider, updatedAt, updatedBy, revision, readonly, sourceName })),
});
const detailResponse = (agent) => Response.json({ ok: true, agent });
const agentRows = (tree) => nodes(tree).filter((node) => node.type === 'li').map((node) => node.props.children);
const searchInput = (tree) => nodes(tree).find((node) => node.type === 'Input' && node.props['aria-label'] === '搜索 Agent');

function mockRequests(t, { personal = [], teams = {}, intercept = () => undefined } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, init });
    const response = intercept(url, init);
    if (response !== undefined) return response;
    assert.equal(init.method ?? 'GET', 'GET');
    const parsed = new URL(url, 'https://weacon.invalid');
    const path = /^\/weacon\/api\/(user|teams\/([1-9]\d*))\/agent-configs(?:\/([1-9]\d*))?$/.exec(parsed.pathname);
    assert.ok(path, `Unexpected GET ${url}`);
    const agents = path[2] ? teams[path[2]] ?? [] : personal;
    if (!path[3]) {
      assert.equal(parsed.searchParams.get('view'), 'summary');
      return summaryResponse(agents);
    }
    assert.equal(parsed.search, '');
    const selected = agents.find((item) => item.id === Number(path[3]));
    assert.ok(selected, `Unexpected detail GET ${url}`);
    return detailResponse(selected);
  });
  return calls;
}

async function renderSettled(ui) {
  await settle();
  ui.render();
  await settle();
  return ui.render();
}

test('a selected local Agent activation gains native history when the drawer refreshes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = { activationId: 'activation-1', ownerId: 'owner', ownerName: 'Owner', ownerAvatar: null, provider: 'pi', title: 'Local Agent' };
  const pending = { ...shared, chatId: null, registration: 'pending_native', registrationCode: null };
  const attached = { ...shared, chatId: 'local-chat', taskId: 'local-task', taskName: 'Native task', sessionId: 'session-id', repos: [] };
  let items = [pending];
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, `${personalApi}/42/chats?view=activations`);
    fetches++;
    return Response.json({ ok: true, chats: items });
  });
  const ui = harness();
  t.after(() => ui.unmount());
  const panel = (tree) => nodes(tree).find((node) => node.type === 'conversation-list').props;
  ui.mountConversations('/api/user/agent-configs/42');
  const waiting = panel(await renderSettled(ui));
  assert.equal(waiting.chats[0].chatId, null);
  assert.equal(waiting.itemStatus(pending), '等待原生历史');
  waiting.onSelectChat(pending);
  assert.equal(panel(ui.render()).preview.props.description, '本地会话已登记，等待原生历史');
  items = [attached];
  t.mock.timers.tick(5_000);
  const selected = panel(await renderSettled(ui));
  assert.equal(fetches, 2);
  assert.equal(selected.itemKey(attached), selected.selectedChatId);
  assert.equal(selected.preview.type, 'conversation-history');
  assert.equal(selected.preview.props.chatId, 'local-chat');
});

test('the Agent drawer identifies a Feishu Bot conversation and opens the same Task Chat', async (t) => {
  const botChat = { chatId: 'bot-chat', taskId: 'group-task', taskName: 'Group task', sessionId: 'session-id', repos: ['repo'],
    ownerId: 'owner', ownerName: 'Owner', ownerAvatar: null, provider: 'codex', title: 'Group question', source: 'bot' };
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, `${teamApi(12)}/42/chats?view=activations`);
    return Response.json({ ok: true, chats: [botChat] });
  });
  const ui = harness();
  t.after(() => ui.unmount());
  const panel = (tree) => nodes(tree).find((node) => node.type === 'conversation-list').props;
  ui.mountConversations('/api/teams/12/agent-configs/42');
  const drawer = panel(await renderSettled(ui));
  assert.equal(drawer.itemStatus(drawer.chats[0]), '飞书 Bot');
  drawer.onSelectChat(drawer.chats[0]);
  const { selectedChatId, preview } = panel(ui.render());
  assert.equal(selectedChatId, botChat.chatId);
  assert.equal(preview.props.chatId, botChat.chatId);
  assert.equal(preview.props.sessionId, botChat.sessionId);
  assert.equal(preview.props.conversationHref, '/weacon/tasks?task=group-task&chat=bot-chat');
});

function browser(t, href = 'https://weacon.invalid/weacon/agents') {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const target = new EventTarget();
  target.location = new URL(href);
  target.history = { state: { next: 'preserved' }, replaceState(state, _title, url) { this.state = state; target.location = new URL(url, target.location); } };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: target });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
}

test('personal rows are usable before the team list or selected detail completes', async (t) => {
  browser(t);
  const teamList = deferred();
  const firstDetail = deferred();
  const first = agent(42, 'First', { agentsMd: '# First config' });
  const second = agent(43, 'Second', { agentsMd: '# Second config' });
  const calls = mockRequests(t, {
    personal: [first, second],
    intercept(url) {
      if (url === summaryUrl(teamApi(12))) return teamList.promise;
      if (url === `${personalApi}/42`) return firstDetail.promise;
      return undefined;
    },
  });
  const ui = harness();
  ui.mountEditor();
  const tree = await renderSettled(ui);
  const rows = agentRows(tree);
  assert.equal(rows.length, 2);
  assert.match(textOf(rows[0]), /First/);
  assert.match(textOf(rows[1]), /Second/);
  assert.equal(nodes(tree).some((node) => node.type === 'editor'), false);
  assert.deepEqual(calls.map(({ url }) => url).sort(), [summaryUrl(personalApi), summaryUrl(teamApi(12)), `${personalApi}/42`].sort());

  rows[1].props.onClick();
  const current = await renderSettled(ui);
  assert.equal(calls.find(({ url }) => url === `${personalApi}/42`).init.signal.aborted, true);
  assert.equal(nodes(current).find((node) => node.type === 'editor').props.value, '# Second config');
  nodes(current).find((node) => node.type === 'Button' && textOf(node) === '编辑').props.onClick();
  nodes(ui.render()).find((node) => node.type === 'editor').props.onChange('# Unsaved second config');
  firstDetail.resolve(detailResponse(first));
  teamList.resolve(summaryResponse([agent(42, 'Team Agent', { scope: 'team', teamId: 12 })]));
  const complete = await renderSettled(ui);
  assert.equal(nodes(complete).find((node) => node.type === 'editor').props.value, '# Unsaved second config');
  assert.match(textOf(complete), /Team Agent/);
  assert.equal(window.location.searchParams.get('agentId'), '43');
  assert.deepEqual(calls.map(({ url }) => url).sort(), [
    summaryUrl(personalApi), summaryUrl(teamApi(12)), `${personalApi}/42`, `${personalApi}/43`,
  ].sort());
  ui.unmount();
});

test('failed team summary and selected detail retry without reloading personal rows', async (t) => {
  browser(t);
  const teamSummary = summaryUrl(teamApi(12));
  const personalDetail = `${personalApi}/42`;
  const failed = new Set();
  const calls = mockRequests(t, {
    personal: [agent(42, 'Personal Agent')],
    teams: { 12: [agent(43, 'Team Agent', { scope: 'team', teamId: 12 })] },
    intercept(url) {
      if ((url === teamSummary || url === personalDetail) && !failed.has(url)) {
        failed.add(url);
        return Response.json({ ok: false, error: '请求暂时失败' }, { status: 503 });
      }
      return undefined;
    },
  });
  const ui = harness();
  ui.mountEditor();
  const failedTree = await renderSettled(ui);
  assert.equal(agentRows(failedTree).length, 1);
  assert.match(textOf(failedTree), /Personal Agent/);
  assert.equal(nodes(failedTree).some((node) => node.type === 'editor'), false);
  assert.equal(window.location.search, '?agentId=42');

  const retries = nodes(failedTree).filter((node) => node.type === 'Button' && textOf(node) === '重试');
  assert.equal(retries.length, 2);
  for (const retry of retries) retry.props.onClick();
  const recovered = await renderSettled(ui);
  assert.match(textOf(recovered), /Team Agent/);
  assert.equal(nodes(recovered).find((node) => node.type === 'editor').props.value, '# Personal Agent');
  const urls = calls.map(({ url }) => url);
  assert.equal(urls.filter((url) => url === summaryUrl(personalApi)).length, 1);
  assert.equal(urls.filter((url) => url === teamSummary).length, 2);
  assert.equal(urls.filter((url) => url === personalDetail).length, 2);
  ui.unmount();
});

test('canceling a draft discards new files without saving or changing the selected Agent', async (t) => {
  browser(t);
  const calls = mockRequests(t, { personal: [agent(42, 'Original')] });
  const ui = harness();
  ui.mountEditor();
  const button = (tree, label) => nodes(tree).find((node) => node.type === 'Button' && textOf(node) === label);
  button(await renderSettled(ui), '编辑').props.onClick();
  nodes(ui.render()).find((node) => node.props['aria-label'] === '新增文件').props.onClick();
  ui.form.setFieldsValue({ path: 'docs/draft.md' });
  const fileModal = nodes(ui.render()).find((node) => node.type === 'Modal' && node.props.title === '新增文件');
  fileModal.props.onOk();
  const created = await renderSettled(ui);
  assert.deepEqual(nodes(created).find((node) => node.type === 'Tree').props.selectedKeys, ['docs/draft.md']);

  button(created, '取消编辑').props.onClick();
  assert.equal(ui.confirmations.length, 1);
  ui.confirmations[0].onOk();
  const reverted = ui.render();
  assert.deepEqual(nodes(reverted).find((node) => node.type === 'Tree').props.selectedKeys, ['AGENTS.md']);
  assert.equal(nodes(reverted).find((node) => node.type === 'editor').props.value, '# Original');
  assert.equal(window.location.search, '?agentId=42');
  assert.ok(calls.every(({ init }) => !init.method));
  ui.unmount();
});

test('search filters both scopes locally without changing the selected Agent or its draft', async (t) => {
  browser(t);
  const calls = mockRequests(t, {
    personal: [agent(42, 'First'), agent(43, 'bugloop')],
    teams: { 12: [agent(43, 'Bugloop Team', { scope: 'team', teamId: 12, readonly: true })] },
  });
  const ui = harness();
  ui.mountEditor();
  const initial = await renderSettled(ui);
  nodes(initial).find((node) => node.type === 'Button' && textOf(node) === '编辑').props.onClick();
  nodes(ui.render()).find((node) => node.type === 'editor').props.onChange('# Unsaved');
  const requestCount = calls.length;

  searchInput(ui.render()).props.onChange({ target: { value: '  BuGlOoP  ' } });
  const filtered = await renderSettled(ui);
  const rows = agentRows(filtered);
  assert.equal(rows.length, 2);
  assert.match(textOf(rows[0]), /bugloop/);
  assert.match(textOf(rows[1]), /Bugloop Team只读/);
  assert.equal(rows.some((row) => row.props['aria-current']), false);
  assert.equal(nodes(filtered).find((node) => node.type === 'editor').props.value, '# Unsaved');
  assert.equal(window.location.search, '?agentId=42');

  searchInput(filtered).props.onChange({ target: { value: 'no match' } });
  const empty = ui.render();
  assert.equal(agentRows(empty).length, 0);
  assert.equal(nodes(empty).filter((node) => node.props.role === 'status' && textOf(node) === '没有匹配的 Agent').length, 2);
  searchInput(empty).props.onChange({ target: { value: '' } });
  assert.equal(agentRows(ui.render())[0].props['aria-current'], true);
  assert.equal(calls.length, requestCount);
  assert.equal(ui.confirmations.length, 0);
  ui.unmount();
});

test('mobile conversation entry is available while the selected config loads or fails', async (t) => {
  browser(t);
  const detail = deferred();
  const openRequests = [];
  window.addEventListener('weacon:open-right-panel', (event) => openRequests.push(event.detail));
  mockRequests(t, {
    personal: [agent(42, 'Personal Agent')],
    intercept: (url) => url === `${personalApi}/42` ? detail.promise : undefined,
  });
  const ui = harness({ teamId: null, isMobile: true });
  ui.mountEditor();
  const conversationButton = (tree) => nodes(tree).find((node) => node.type === 'Button' && textOf(node) === '查看 Agent 对话');
  const pending = await renderSettled(ui);
  assert.equal(nodes(pending).some((node) => node.type === 'editor'), false);
  conversationButton(pending).props.onClick();

  detail.resolve(Response.json({ ok: false, error: '配置加载失败' }, { status: 503 }));
  const failed = await renderSettled(ui);
  assert.match(textOf(failed), /配置加载失败/);
  conversationButton(failed).props.onClick();
  assert.equal(openRequests.length, 2);
  ui.unmount();
});

test('a team deep link waits for restored team context and selects the team ID namespace', async (t) => {
  const query = '?scope=team&teamId=12&agentId=42&keep=yes';
  browser(t, `https://weacon.invalid/weacon/agents${query}#files`);
  const teamList = deferred();
  const personal = agent(42, 'Personal Agent');
  const team = agent(42, 'Team Agent', { scope: 'team', teamId: 12 });
  const calls = mockRequests(t, {
    personal: [personal], teams: { 12: [team] },
    intercept: (url) => url === summaryUrl(teamApi(12)) ? teamList.promise : undefined,
  });
  const ui = harness({ teamId: null, scopeReady: false });
  ui.mountEditor();
  assert.match(textOf(await renderSettled(ui)), /Personal Agent/);
  assert.equal(window.location.search, query);
  assert.deepEqual(calls.map(({ url }) => url), [summaryUrl(personalApi)]);

  ui.setTeamContext({ teamId: null, restoringTeamId: 12, scopeReady: true, loading: true });
  await renderSettled(ui);
  assert.equal(window.location.search, query);
  ui.setTeamContext({ teamId: 12 });
  await renderSettled(ui);
  assert.equal(window.location.search, query);
  teamList.resolve(summaryResponse([team]));
  const tree = await renderSettled(ui);
  assert.equal(nodes(tree).find((node) => node.type === 'editor').props.value, '# Team Agent');
  assert.equal(window.location.search, query);
  assert.equal(window.location.hash, '#files');
  assert.deepEqual(calls.map(({ url }) => url), [summaryUrl(personalApi), summaryUrl(teamApi(12)), `${teamApi(12)}/42`]);
  ui.unmount();
});

test('a deep link for a different team falls back without reusing its Agent ID in another scope', async (t) => {
  browser(t, 'https://weacon.invalid/weacon/agents?scope=team&teamId=12&agentId=42&keep=yes');
  const personal = [agent(41, 'First personal Agent'), agent(42, 'Other personal Agent')];
  const team = agent(42, 'Selected team Agent', { scope: 'team', teamId: 13 });
  const calls = mockRequests(t, { personal, teams: { 13: [team] } });
  const ui = harness({ teamId: 13 });
  ui.mountEditor();
  const tree = await renderSettled(ui);
  assert.equal(nodes(tree).find((node) => node.type === 'editor').props.value, '# First personal Agent');
  assert.equal(window.location.searchParams.get('agentId'), '41');
  assert.equal(window.location.searchParams.get('keep'), 'yes');
  assert.equal(window.location.searchParams.has('scope'), false);
  assert.equal(window.location.searchParams.has('teamId'), false);
  assert.deepEqual(calls.map(({ url }) => url).sort(), [summaryUrl(personalApi), summaryUrl(teamApi(13)), `${personalApi}/41`].sort());
  ui.unmount();
});

test('members get create, edit and delete controls and lose them when demoted', async (t) => {
  browser(t, 'https://weacon.invalid/weacon/agents?scope=team&teamId=12&agentId=42');
  const team = agent(42, 'Team Agent', { scope: 'team', teamId: 12, version: 'team:1' });
  const calls = mockRequests(t, {
    teams: { 12: [team] },
    intercept: (_url, init) => init.method === 'PUT'
      ? detailResponse({ ...team, agentsMd: '# New rules', revision: 2, version: 'team:2' }) : undefined,
  });
  const ui = harness({ role: 'member' });
  ui.mountEditor();
  const tree = await renderSettled(ui);
  const group = nodes(tree).find(node => node.props['aria-label'] === '团队 Agent · Team 12');
  assert.ok(group);
  assert.match(textOf(group), /新增/);
  assert.doesNotMatch(textOf(group), /只读/);
  assert.equal(nodes(tree).some(node => node.type === 'delete-agent'), true);
  assert.equal(nodes(tree).find(node => node.type === 'agent-name').props.readonly, false);
  nodes(tree).find(node => node.type === 'Button' && textOf(node) === '编辑').props.onClick();
  const editor = nodes(ui.render()).find(node => node.type === 'editor');
  assert.equal(editor.props.editable, true);
  editor.props.onChange('# New rules');
  nodes(ui.render()).find(node => node.type === 'Button' && textOf(node) === '保存').props.onClick();
  const updated = await renderSettled(ui);
  const write = calls.find(call => call.init.method === 'PUT');
  assert.equal(write.url, `${teamApi(12)}/42`);
  assert.equal(JSON.parse(write.init.body).expectedVersion, 'team:1');
  assert.equal(JSON.parse(write.init.body).agentsMd, '# New rules');
  assert.match(textOf(updated), /版本 2/);
  ui.setTeamContext({ teamId: 12, role: 'observer' });
  assert.equal(nodes(ui.render()).some(node => node.type === 'Button' && textOf(node) === '编辑'), false);
  assert.equal(nodes(ui.render()).some(node => node.type === 'delete-agent'), false);
  ui.unmount();
});

test('old team GET is aborted and cannot overwrite the next team, whose read-only config is not a soft link', async (t) => {
  browser(t);
  const old = deferred();
  const teamB = agent(42, 'Team B', { scope: 'team', teamId: 13, readonly: true });
  const calls = mockRequests(t, {
    teams: { 13: [teamB] },
    intercept: (url) => url === summaryUrl(teamApi(12)) ? old.promise : undefined,
  });
  const ui = harness();
  ui.mountEditor();
  ui.setTeamContext({ teamId: 13, role: 'observer' });
  ui.render();
  assert.equal(calls.find((call) => call.url === summaryUrl(teamApi(12))).init.signal.aborted, true);
  await renderSettled(ui);
  old.resolve(summaryResponse([agent(42, 'Team A', { scope: 'team', teamId: 12 })]));
  const tree = await renderSettled(ui);
  assert.match(textOf(tree), /Team B/);
  assert.doesNotMatch(textOf(tree), /Team A|软链|其他用户/);
  assert.equal(nodes(tree).find((node) => node.type === 'agent-name').props.readonly, true);
  assert.equal(nodes(tree).find((node) => node.type === 'editor').props.editable, false);
  assert.equal(calls.filter((call) => call.url === summaryUrl(personalApi)).length, 1);
  ui.unmount();
});

for (const scope of ['personal', 'team']) {
  test(`${scope} Agent selection updates URL and survives refresh`, async (t) => {
    const teamQuery = scope === 'team' ? '&scope=team&teamId=12' : '';
    browser(t, `https://weacon.invalid/weacon/agents?keep=yes${teamQuery}#files`);
    const owner = scope === 'team' ? { scope, teamId: 12 } : { scope };
    const agents = [agent(42, 'First', owner), agent(43, 'Second', owner)];
    mockRequests(t, scope === 'team' ? { teams: { 12: agents } } : { personal: agents });
    const ui = harness();
    ui.mountEditor();
    agentRows(await renderSettled(ui)).find((row) => textOf(row).includes('Second')).props.onClick();
    assert.equal(window.location.pathname, '/weacon/agents');
    assert.equal(window.location.searchParams.get('agentId'), '43');
    assert.equal(window.location.searchParams.get('scope'), scope === 'team' ? 'team' : null);
    assert.equal(window.location.searchParams.get('keep'), 'yes');
    assert.equal(window.location.hash, '#files');
    assert.deepEqual(window.history.state, { next: 'preserved' });
    ui.unmount();
    const refreshed = harness();
    refreshed.mountEditor();
    assert.equal(nodes(await renderSettled(refreshed)).find((node) => node.type === 'editor').props.value, '# Second');
    refreshed.unmount();
  });
}

test('invalid selection falls back, deletion updates URL, and empty lists clear only agentId', async (t) => {
  browser(t, 'https://weacon.invalid/weacon/agents?keep=yes&agentId=missing');
  mockRequests(t, { personal: [agent(42, 'First'), agent(43, 'Second')] });
  const ui = harness();
  ui.mountEditor();
  let tree = await renderSettled(ui);
  assert.equal(window.location.searchParams.get('agentId'), '42');
  nodes(tree).find((node) => node.type === 'delete-agent').props.onDeleted(42);
  tree = await renderSettled(ui);
  assert.equal(window.location.searchParams.get('agentId'), '43');
  assert.equal(nodes(tree).find((node) => node.type === 'editor').props.value, '# Second');
  nodes(tree).find((node) => node.type === 'delete-agent').props.onDeleted(43);
  ui.render();
  assert.equal(window.location.search, '?keep=yes');
  ui.unmount();
  const empty = harness();
  mockRequests(t);
  window.location.search = '?keep=yes&agentId=42';
  empty.mountEditor();
  await renderSettled(empty);
  assert.equal(window.location.search, '?keep=yes');
  empty.unmount();
});

test('dirty selection changes URL only after confirmation; failed loads preserve the deep link', async (t) => {
  browser(t, 'https://weacon.invalid/weacon/agents?agentId=42');
  mockRequests(t, { personal: [agent(42, 'First'), agent(43, 'Second')] });
  const ui = harness();
  ui.mountEditor();
  nodes(await renderSettled(ui)).find((node) => node.type === 'Button' && textOf(node) === '编辑').props.onClick();
  nodes(ui.render()).find((node) => node.type === 'editor').props.onChange('# Unsaved');
  agentRows(ui.render()).find((row) => textOf(row).includes('Second')).props.onClick();
  assert.equal(window.location.search, '?agentId=42');
  assert.equal(nodes(ui.render()).find((node) => node.type === 'editor').props.value, '# Unsaved');
  ui.confirmations[0].onOk();
  assert.equal(window.location.search, '?agentId=43');
  assert.equal(nodes(await renderSettled(ui)).find((node) => node.type === 'editor').props.value, '# Second');
  ui.unmount();
  const failed = harness();
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('network failed'); });
  failed.mountEditor();
  await renderSettled(failed);
  assert.equal(window.location.search, '?agentId=43');
  failed.unmount();
});

test('saving locks content editing until the versioned response arrives', async (t) => {
  browser(t);
  const write = deferred();
  const calls = mockRequests(t, {
    personal: [agent(42, 'Reviewer')],
    intercept: (_url, init) => init.method === 'PUT' ? write.promise : undefined,
  });
  const ui = harness();
  ui.mountEditor();
  let tree = await renderSettled(ui);
  nodes(tree).find((node) => node.type === 'Button' && textOf(node) === '编辑').props.onClick();
  tree = ui.render();
  nodes(tree).find((node) => node.type === 'editor').props.onChange('# Changed');
  tree = ui.render();
  nodes(tree).find((node) => node.type === 'Button' && textOf(node) === '保存').props.onClick();
  assert.equal(JSON.parse(calls.find((call) => call.init.method === 'PUT').init.body).expectedVersion, 'v42');
  tree = ui.render();
  const editor = nodes(tree).find((node) => node.type === 'editor');
  assert.equal(editor.props.editable, false);
  editor.props.onChange('# late keystroke');
  assert.equal(nodes(ui.render()).find((node) => node.type === 'editor').props.value, '# Changed');
  write.resolve(detailResponse(agent(42, 'Reviewer', { version: 'v43', agentsMd: '# Changed' })));
  assert.equal(nodes(await renderSettled(ui)).find((node) => node.type === 'editor').props.value, '# Changed');
  assert.equal(calls.filter((call) => call.url === `${personalApi}/42` && (call.init.method ?? 'GET') === 'GET').length, 1);
  ui.unmount();
});

test('private DevBoxes explain the grant and another admin cannot browse a private Task list', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return Response.json({ ok: true, available: true, bindingAvailable: true, templates: [],
      devboxes: [{ id: 'mine', name: 'Work', private: true, status: 'online' }] });
  });
  const ui = harness();
  t.after(() => ui.unmount());
  const panel = ui.mountDispatchFields({ boundWorkspace: { devboxId: 'other', taskId: 'bound' } },
    [{ id: 'other', taskId: 'bound', status: 'online' }]);
  const input = label => nodes(panel.get()).find(node => node.props['aria-label'] === label).props;
  await renderSettled(ui);
  assert.match(input('绑定工作区 DevBox').options[1].label, /仅此 Agent 可用/);
  assert.equal(input('绑定工作区 Task').disabled, true);
  assert.equal(calls.length, 1);
  input('派发工作区').onChange({ target: { value: 'new' } });
  const pool = input('DevBox 列表');
  assert.equal(pool.options.length, 1);
  assert.match(pool.options[0].label, /未共享给本团队/);
  pool.onChange(['mine']);
  assert.match(textOf(panel.get()), /团队成员可通过此 Agent.*不会开启整机共享/);
  pool.onChange([]);
  assert.doesNotMatch(textOf(panel.get()), /不会开启整机共享/);
});

test('binding mode selects a Task on the chosen DevBox and switching mode preserves new-workspace defaults', async (t) => {
  const calls = [];
  const previous = deferred();
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url);
    const devboxId = new URL(url, 'https://weacon.invalid').searchParams.get('devboxId');
    if (devboxId === 'first') return previous.promise;
    if (devboxId === 'second') return Response.json({ ok: true, tasks: [{ taskId: 'active-task', name: 'Active' }] });
    return Response.json({ ok: true, available: true, bindingAvailable: true, templates: [{ id: 3, teamId: 12, name: 'Template' }],
      devboxes: ['first', 'second'].map((id) => ({ id, name: id, status: 'online' })) });
  });
  const ui = harness();
  t.after(() => ui.unmount());
  const defaults = { repositoryTemplate: { id: 3, teamId: 12 }, devboxIds: ['first'] };
  const panel = ui.mountDispatchFields(defaults);
  const input = (label) => nodes(panel.get()).find((node) => node.props['aria-label'] === label).props;
  await renderSettled(ui);
  assert.equal(input('派发工作区').value, 'new');
  input('派发工作区').onChange({ target: { value: 'bound' } });
  input('绑定工作区 DevBox').onChange('first');
  panel.get();
  input('绑定工作区 DevBox').onChange('second');
  await renderSettled(ui);
  previous.resolve(Response.json({ ok: true, tasks: [{ taskId: 'stale-task', name: 'Stale' }] }));
  await renderSettled(ui);
  assert.deepEqual(input('绑定工作区 Task').options.map((option) => option.value), ['active-task']);
  input('绑定工作区 Task').onChange('active-task');
  assert.deepEqual(panel.getValue().boundWorkspace, { devboxId: 'second', taskId: 'active-task' });
  assert.ok(calls.some((url) => url.endsWith('teamId=12&devboxId=second')));
  input('派发工作区').onChange({ target: { value: 'new' } });
  assert.deepEqual(panel.getValue(), { ...defaults, boundWorkspace: null });
});

test('a created Agent clears the search and is displayed from the mutation response without a second GET', async (t) => {
  browser(t);
  const created = agent(42, 'New Agent', { agentsMd: '# New config' });
  const calls = mockRequests(t, {
    intercept(url, init) {
      if (url === personalApi && init.method === 'POST') return detailResponse(created);
      return undefined;
    },
  });
  const ui = harness({ teamId: null });
  ui.mountEditor();
  let tree = await renderSettled(ui);
  searchInput(tree).props.onChange({ target: { value: 'old agent' } });
  tree = ui.render();
  nodes(tree).find((node) => node.type === 'Button' && textOf(node) === '新增').props.onClick();
  ui.form.values = { name: created.name, defaultProvider: created.defaultProvider };
  tree = ui.render();
  await nodes(tree).find((node) => node.type === 'Modal' && node.props.open).props.onOk();
  tree = await renderSettled(ui);
  assert.equal(searchInput(tree).props.value, '');
  assert.match(textOf(agentRows(tree)[0]), /New Agent/);
  assert.equal(agentRows(tree)[0].props['aria-current'], true);
  assert.equal(nodes(tree).find((node) => node.type === 'editor').props.value, '# New config');
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method ?? 'GET']), [
    [summaryUrl(personalApi), 'GET'], [personalApi, 'POST'],
  ]);
  ui.unmount();
});

test('ZIP parsing is discarded if the selected Agent changes before parsing completes', async (t) => {
  browser(t);
  const zip = deferred();
  mockRequests(t, { personal: [agent(42, 'First'), agent(43, 'Second')] });
  const ui = harness({ parseZip: () => zip.promise });
  ui.mountEditor();
  const tree = await renderSettled(ui);
  nodes(tree).find((node) => node.type === 'input' && node.props.type === 'file').props.onChange({ target: { files: [{ name: 'old.zip' }] } });
  agentRows(tree).find((row) => textOf(row).includes('Second')).props.onClick();
  ui.render();
  zip.resolve({ agentsMd: '# Old ZIP', skills: [] });
  const current = await renderSettled(ui);
  assert.equal(ui.confirmations.length, 0);
  assert.equal(nodes(current).find((node) => node.type === 'editor').props.value, '# Second');
  ui.unmount();
});

test('share snapshot retries send a stable request ID, and navigation discards its pending response', async (t) => {
  const requests = [], response = deferred();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, payload: JSON.parse(init.body) });
    if (requests.length === 1) throw new Error('lost response');
    return response.promise;
  });
  const ui = harness();
  const transfer = ui.mountTransfers();
  const button = nodes(transfer.get().importButton).find((node) => node.type === 'Button');
  button.props.onClick();
  ui.form.values = { link: 'a'.repeat(43), mode: 'snapshot' };
  let modal = nodes(transfer.get().modals).find((node) => node.type === 'Modal');
  await modal.props.onOk();
  modal = nodes(transfer.get().modals).find((node) => node.type === 'Modal');
  const pending = modal.props.onOk();
  await settle();
  assert.equal(requests[0].url, '/weacon/api/user/agent-configs/import');
  assert.equal(requests[0].payload.mode, 'snapshot');
  assert.match(requests[0].payload.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(requests[0].payload.requestId, requests[1].payload.requestId);
  ui.unmount();
  response.resolve(Response.json({ ok: true, agent: agent(42, 'Old import') }));
  await pending;
  assert.equal(transfer.imported.length, 0);
});

test('navigation destroys pending page confirmations instead of leaving an old Agent action visible', async (t) => {
  browser(t);
  mockRequests(t, { personal: [agent(42, 'First'), agent(43, 'Second')] });
  const ui = harness();
  ui.mountEditor();
  let tree = await renderSettled(ui);
  nodes(tree).find((node) => node.type === 'Button' && textOf(node) === '编辑').props.onClick();
  tree = ui.render();
  nodes(tree).find((node) => node.type === 'editor').props.onChange('# Unsaved');
  tree = ui.render();
  agentRows(tree).find((row) => textOf(row).includes('Second')).props.onClick();
  assert.equal(ui.confirmations.length, 1);
  assert.equal(ui.confirmations[0].destroyed, false);
  ui.unmount();
  assert.equal(ui.confirmations[0].destroyed, true);
});

test('the editor exposes sibling wiki assets and preserves binary bytes while saving a text edit', async (t) => {
  browser(t);
  const binary = { path: 'media/logo.png', content: 'iVBORwD/', encoding: 'base64' };
  const source = { ...agent(42, 'Files'), files: [binary, { path: 'wiki/a.md', content: '# Wiki' }] };
  let written;
  mockRequests(t, {
    personal: [source],
    intercept: (_url, init) => {
      if (init.method === 'PUT') {
        written = JSON.parse(init.body);
        return detailResponse({ ...source, ...written });
      }
      return undefined;
    },
  });
  const ui = harness();
  ui.mountEditor();
  let tree = await renderSettled(ui);
  const fileTree = nodes(tree).find((node) => node.type === 'Tree');
  assert.deepEqual(fileTree.props.treeData.map((node) => node.key), ['AGENTS.md', 'media', 'wiki']);
  nodes(tree).find((node) => node.type === 'Button' && textOf(node) === '编辑').props.onClick();
  tree = ui.render();
  nodes(tree).find((node) => node.type === 'Tree').props.onSelect([], { node: { key: 'wiki/a.md', isLeaf: true } });
  nodes(ui.render()).find((node) => node.type === 'editor').props.onChange('# Updated wiki');
  nodes(ui.render()).find((node) => node.type === 'Button' && textOf(node) === '保存').props.onClick();
  await renderSettled(ui);
  assert.equal(written.files.find((file) => file.path === 'wiki/a.md').content, '# Updated wiki');
  assert.deepEqual(written.files.find((file) => file.path === binary.path), binary);
  nodes(ui.render()).find((node) => node.type === 'Tree').props.onSelect([], { node: { key: binary.path, isLeaf: true } });
  assert.match(textOf(ui.render()), /二进制资源/);
  assert.equal(nodes(ui.render()).some((node) => node.type === 'editor'), false);
  ui.unmount();
});
