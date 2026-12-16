// Run node bin/temporary-chat-browser.fixture.mjs and open its URL in a fresh playwright-cli session.
// playwright-cli run-code --filename=bin/composer-user-tree.browser.mjs
async page => {
  if (await page.title() !== 'Temporary chat browser fixture') throw Error('Expected the offline chat fixture');
  const check = (condition, message) => { if (!condition) throw Error(message); };
  const errors = [], preparations = [], requests = [], sends = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => { if (req.url().endsWith('/api/tasks/chat/send')) sends.push(req.postDataJSON()); });
  const chat = (chatId, chatKind, label, enabled = true, provider = 'codex') => ({
    id: 'chat:' + chatId, kind: 'chat', chatId, chatKind, label, enabled, provider, taskName: '支付改造',
  });
  const items = [
    { id: 'user:alice', kind: 'user', userId: 'alice', label: 'Alice', email: 'alice@example.test',
      enabled: true, chatCount: 3, sessionCount: 2, chats: [
        chat('draft', 'task-chat', '尚未开始', false),
        chat('agent', 'agent-chat', '接口评审'),
        chat('plain', 'task-chat', '回归测试', true, 'claude-code'),
      ] },
    { id: 'user:bob', kind: 'user', userId: 'bob', label: 'Bob', email: 'bob@example.test',
      enabled: false, chatCount: 1, sessionCount: 0, chats: [{ ...chat('single', 'agent-chat', '资料整理', true, 'antigravity'), singleOnly: true }] },
  ];
  let fail = true;
  await page.route('**/api/tasks/chat/*/agent-dispatches', route => route.fulfill({ json: { ok: true, dispatches: [] } }));
  await page.route('**/api/tasks/chat/*/mentions?*', route => {
    const url = route.request().url();
    if (!url.includes('kinds=user')) return route.fulfill({ json: { ok: true, items: [] } });
    requests.push(url);
    if (fail) { fail = false; return route.fulfill({ status: 502, json: { ok: false, error: '模拟失败' } }); }
    return route.fulfill({ json: { ok: true, items } });
  });
  await page.route('**/api/tasks/chat/*/user-references*', route => {
    if (route.request().method() === 'POST') preparations.push(route.request().postDataJSON());
    const reference = { id: 'ref', userId: 'alice', status: 'ready', total: 2, completed: 2 };
    return route.fulfill({ json: { ok: true, reference, references: [reference] } });
  });
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.getByRole('button', { name: '收起右侧栏' }).click();
  const input = page.locator('textarea.weacon-chat-composer:visible').first();
  const tree = page.getByRole('tree', { name: '引用当前需求下的用户或对话' });
  const expand = tree.getByRole('button', { name: '展开 Alice 的对话' });
  for (const [name, id, theme] of [['主对话 A（Claude）', 'main-a', 'light'], ['主对话 B（Codex）', 'main-b', 'dark']]) {
    await page.getByRole('button', { name, exact: true }).click();
    await input.waitFor();
    await input.fill('@');
    await page.getByRole('tab', { name: 'User', exact: true }).click();
    if (theme === 'light') {
      await tree.getByText(/模拟失败/).waitFor();
      await input.press('Enter');
    }
    await expand.waitFor();
    check(await tree.getByRole('treeitem').count() === 2, 'Rows should start collapsed');
    const before = requests.length;
    if (theme === 'light') await expand.click();
    else await input.press('Shift+Enter');
    await tree.getByText('接口评审').waitFor();
    await input.press('Shift+Enter');
    await expand.waitFor();
    await input.press('Shift+Enter');
    await tree.getByText('接口评审').waitFor();
    check(await input.inputValue() === '@' && await input.evaluate(el => document.activeElement === el), 'Expansion selected or blurred');
    check(await tree.getByRole('button', { name: /尚未开始/ }).isDisabled(), 'Unsent chat was enabled');
    check(await tree.getByText('Agent Chat', { exact: true }).count() === 1, 'Agent Chat label missing');
    check(await tree.getByText('Chat', { exact: true }).count() === 2, 'Chat label missing');
    await input.press('ArrowDown');
    check((await input.getAttribute('aria-activedescendant'))?.endsWith('chat%3Aagent'), 'Keyboard did not skip disabled row');
    await page.screenshot({ path: '/tmp/weacon-user-tree-' + theme + '.png' });
    if (theme === 'dark') {
      await page.setViewportSize({ width: 375, height: 700 });
      await page.screenshot({ path: '/tmp/weacon-user-tree-mobile.png' });
      check(await tree.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1), 'Tree overflows narrow screen');
      await page.setViewportSize({ width: 1200, height: 800 });
    }
    check(requests.length === before, 'Expansion reloaded candidates');
    if (theme === 'light') await input.press('Enter');
    else await tree.getByText('接口评审').click();
    check((await input.inputValue()).trim() === '@chat:agent', 'Wrong Agent Chat token');
    check(preparations.length === (theme === 'light' ? 0 : 1), 'Individual Chat prepared a whole user');
    await input.pressSequentially('@');
    await page.getByRole('tab', { name: 'User', exact: true }).click();
    await expand.waitFor();
    const searchRequests = requests.length;
    await input.pressSequentially('回归');
    await tree.getByText('回归测试').waitFor();
    check(await tree.locator('mark').count() === 2 && requests.length === searchRequests, 'Title search or highlight failed');
    await input.press('Tab');
    check((await input.inputValue()).trim() === '@chat:agent @chat:plain', 'Search picked the parent user');
    await input.pressSequentially('@');
    await page.getByRole('tab', { name: 'User', exact: true }).click();
    await expand.waitFor();
    await input.pressSequentially('xyz404');
    await tree.getByText('没有匹配的用户或对话').waitFor();
    await input.press('Enter');
    check((await input.inputValue()).endsWith('@xyz404'), 'Empty menu submitted the draft');
    for (let i = 0; i < 6; i++) await input.press('Backspace');
    await input.pressSequentially('尚未开始');
    await tree.getByText('未生成会话').waitFor();
    await input.press('Enter');
    check((await input.inputValue()).endsWith('@尚未开始'), 'Disabled search result selected the whole user');
    for (let i = 0; i < 4; i++) await input.press('Backspace');
    await tree.getByRole('button', { name: '展开 Bob 的对话' }).click();
    check(await tree.getByRole('button', { name: /Bob.*仅可单选/ }).isDisabled(), 'Unsupported group is selectable');
    check(await tree.getByRole('button', { name: /资料整理/ }).isEnabled(), 'Single-only chat unavailable');
    await input.press('Escape');
    await tree.waitFor({ state: 'hidden' });
    await input.press('Backspace');
    await input.pressSequentially('@ali');
    await page.getByRole('tab', { name: 'User', exact: true }).click();
    await expand.waitFor();
    check(await tree.getByRole('treeitem').count() === 1, 'Name filtering failed');
    await tree.getByRole('button', { name: /Alice.*alice@example/ }).click();
    await page.getByText(/会话资料已就绪/).waitFor();
    check(preparations.at(-1)?.userId === 'alice', 'Selecting user did not prepare');
    await input.pressSequentially('对比');
    const posted = page.waitForRequest('**/api/tasks/chat/send');
    await input.press('Enter');
    await posted;
    await page.getByText(/已收到：/).first().waitFor();
    const sent = sends.at(-1);
    check(sent?.chatId === id && sent.mentions.map(m => m.token).join(' ') === '@chat:agent @chat:plain @user:alice'
      && sent.mentions[2].referenceId === 'ref', 'Incorrect outgoing mentions ' + JSON.stringify(sent));
    if (theme === 'light') await page.getByRole('button', { name: '当前为浅色模式，点击切换' }).click();
  }
  check(requests.every(url => url.includes('includeUserChats=1')), 'Legacy flat request made');
  check(!errors.length, errors.join(' | '));
  return { panels: sends.map(request => request.chatId), preparations, requests: requests.length };
}
