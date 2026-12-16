// playwright-cli -s=weacon-local-chat run-code --filename=platform/bin/local-chats-browser.check.mjs
(async page => {
  const check = (value, message) => { if (!value) throw new Error(message); };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const controlRequests = [];
  await page.route('**/api/tasks/chat/*/local-control**', async route => {
    controlRequests.push(route.request().method());
    await route.fulfill({ status: 403, json: { ok: false } });
  });
  const folder = page.locator('[data-local-folder-id="folder-one"]');
  const openFolder = folder.getByRole('button', { name: '展开目录 payments', exact: true });
  const closeFolder = folder.getByRole('button', { name: '收起目录 payments', exact: true });
  const folderMenu = folder.getByRole('button', { name: '更多目录操作', exact: true });
  const refundChat = folder.getByRole('button', { name: '完善退款异常处理 · 由终端管理', exact: true });
  const refundBranch = folder.getByRole('button', { name: /^(展开|收起)分支 feat\/refund$/ });
  const getCalls = async () => (await page.request.get(page.url().replace(/\/$/, '') + '/calls')).json();
  const openGroup = page.getByRole('button', { name: '展开本地对话', exact: true });
  const closeGroup = page.getByRole('button', { name: '收起本地对话', exact: true });
  await openGroup.waitFor();
  const initialCalls = await getCalls();
  check(await openGroup.getAttribute('aria-expanded') === 'false' && await folder.count() === 0
    && initialCalls.length > 0 && initialCalls.every(call => call.query?.level === 'folders'),
    'expanding the DevBox should only load folders and show a collapsed group');
  await page.getByText('本地对话', { exact: true }).click();
  await openFolder.waitFor();
  check((await getCalls()).every(call => call.query?.level === 'folders'), 'closed folders loaded descendants');
  const treeRoute = '**/api/tasks/local-tree?**';
  let failBranch = true;
  let releaseChats;
  const chatGate = new Promise(resolve => { releaseChats = resolve; });
  await page.route(treeRoute, async route => {
    if (route.request().url().includes('level=branches') && failBranch) {
      failBranch = false;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '分支加载测试失败' }) });
    } else if (route.request().url().includes('level=chats')) {
      await chatGate;
      await route.fulfill({ json: { ok: true, items: [], nextCursor: null } }).catch(() => {});
    } else await route.continue();
  });
  await openFolder.locator('..').getByText('payments', { exact: true }).click();
  await page.getByText('分支加载测试失败', { exact: true }).waitFor();
  const chatRequest = page.waitForRequest(request => request.url().includes('level=chats'));
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await chatRequest;
  const loading = folder.locator('[aria-busy="true"]');
  await loading.waitFor({ state: 'attached' });
  check(await refundBranch.count() === 0, 'sole branch rendered a branch row');
  check(await page.getByRole('button', { name: '展开目录 payments', exact: true }).count() === 1, 'expanding one folder expanded its sibling');
  await closeFolder.click();
  releaseChats();
  await page.unroute(treeRoute);
  check(await loading.count() === 0, 'collapsed folder retained its descendant loader');
  const descendantCalls = calls => calls.filter(call => call.query?.level === 'chats').length;
  const beforeCollapsedPoll = descendantCalls(await getCalls());
  await page.waitForTimeout(5200);
  check(descendantCalls(await getCalls()) === beforeCollapsedPoll, 'closed folder polled conversations');
  await openFolder.click();
  await refundChat.waitFor();
  check(await folderMenu.locator('..').getByText('3', { exact: true }).count() === 1, 'directory did not show the sole branch Chat count');
  await folderMenu.click();
  await page.getByRole('menu').getByText('隐藏本地分支（feat/refund）', { exact: true }).waitFor();
  await page.getByRole('menu').getByText('归档目录', { exact: true }).waitFor();
  check(await closeFolder.isVisible(), 'directory menu collapsed the directory');
  await folderMenu.click();
  check(await page.getByText('payments', { exact: true }).count() === 2, 'same-basename folders were merged');
  await page.getByText('payments', { exact: true }).first().hover();
  await page.getByRole('tooltip').getByText('/home/alice/work/payments', { exact: true }).waitFor();
  const hierarchy = await page.evaluate(() => {
    const tree = document.querySelector('[data-local-chat-tree]');
    const local = document.querySelector('[aria-label="收起本地对话"]').parentElement;
    const folder = tree.querySelector('[aria-label="收起目录 payments"]').parentElement;
    const chat = tree.querySelector('[aria-label="完善退款异常处理 · 由终端管理"]');
    const x = row => row.querySelector('.ant-typography').getBoundingClientRect().left;
    const guideWidth = group => getComputedStyle(group, '::before').borderInlineStartWidth;
    const guides = [guideWidth(local.parentElement.parentElement), guideWidth(tree.parentElement)];
    for (let group = chat.parentElement.parentElement; group !== folder.parentElement; group = group.parentElement) {
      const width = guideWidth(group);
      if (width !== '0px') guides.push(width);
    }
    return {
      labels: [document.querySelector('[data-local-tree-device-label]').getBoundingClientRect().left, x(local), x(folder), x(chat)],
      guides,
    };
  });
  const hierarchyIndent = [20, 20, 20];
  check(hierarchy.labels.every((x, index) => index === 0 || Math.abs(x - hierarchy.labels[index - 1] - hierarchyIndent[index - 1]) < 0.5),
    `Every level must indent by 20px: ${hierarchy.labels.join(', ')}`);
  check(hierarchy.guides.length === 3 && hierarchy.guides.every(width => width === '1px'),
    `Unexpected guides for a single branch: ${hierarchy.guides.join(', ')}`);
  const normalWidth = await page.locator('[data-local-tree-sidebar]').evaluate(sidebar => {
    const width = sidebar.style.width;
    sidebar.style.width = '260px';
    return width;
  });
  const narrow = await page.locator('[data-local-tree-sidebar]').evaluate(sidebar => {
    const rows = [...sidebar.querySelectorAll('[data-local-chat-tree] button[aria-current], [data-local-chat-tree] button[title$="由终端管理"]')];
    return { overflow: sidebar.scrollWidth > sidebar.clientWidth,
      rightEdges: rows.map(row => row.lastElementChild.getBoundingClientRect().right) };
  });
  check(!narrow.overflow, 'the minimum sidebar width overflows horizontally');
  check(narrow.rightEdges.length > 0 && narrow.rightEdges.every(x => Math.abs(x - narrow.rightEdges[0]) < 0.5),
    'Provider column is not right-aligned at the minimum sidebar width');
  await page.locator('[data-local-tree-sidebar]').evaluate((sidebar, width) => { sidebar.style.width = width; }, normalWidth);
  await page.getByRole('button', { name: '收起开发机「Fixture DevBox」', exact: true }).click();
  check(await page.locator('[data-local-chat-tree]').count() === 0, 'DevBox collapse did not hide its local conversations');
  await page.getByRole('button', { name: '展开开发机「Fixture DevBox」', exact: true }).click();
  await openGroup.press('Enter');
  await openFolder.waitFor();
  check(await refundChat.count() === 0, 'DevBox reopen must reset local folders to collapsed');
  await openFolder.click();
  await refundChat.waitFor();
  await page.evaluate(() => localStorage.setItem('weacon:chat-message-queue:v1:chat-codex', JSON.stringify([{ id: 'legacy-local', text: 'must not be submitted' }])));
  await refundChat.click();
  await page.getByText('Codex历史回复 1', { exact: true }).waitFor();
  await page.getByRole('textbox').waitFor({ state: 'detached' });
  await closeGroup.click();
  const beforeCollapse = (await getCalls()).length;
  await page.waitForTimeout(5200);
  const polls = (await getCalls()).slice(beforeCollapse).filter(call => call.path === '/api/tasks/local-tree');
  check(polls.length > 0 && polls.every(call => call.query.level === 'folders') && await folder.count() === 0,
    'only folder polling should continue while the group is collapsed');
  check(await page.getByText('Codex历史回复 1', { exact: true }).isVisible(), 'collapsing the group cleared the selected conversation');
  await openGroup.press('Space');
  await openFolder.waitFor();
  await openFolder.click();
  await refundChat.waitFor();

  let releaseBranchPage;
  const holdBranchPage = () => new Promise(resolve => { releaseBranchPage = resolve; });
  let branchPageGate = holdBranchPage();
  const isRefundBranches = url => url.includes('level=branches') && url.includes('folderId=folder-one');
  const isSecondBranchPage = url => /[?&]after=2(?:&|$)/.test(url);
  await page.route(treeRoute, async route => {
    const url = route.request().url();
    if (!isRefundBranches(url)) {
      await route.continue();
      return;
    }
    if (isSecondBranchPage(url)) {
      await branchPageGate;
      await route.fulfill({ json: { ok: true, items: [{
        task: { id: 3, task_id: 'task-sidebar', created_at: '2026-11-15' },
        branchName: 'feat/sidebar', branchKind: 'branch', chatCount: 1,
      }], nextCursor: null } });
      return;
    }
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), nextCursor: '2' } });
  });
  const waitForBranchPage = () => page.waitForRequest(request =>
    isRefundBranches(request.url()) && isSecondBranchPage(request.url()), { timeout: 15000 });
  await waitForBranchPage();
  check(await refundBranch.count() === 0 && await refundChat.isVisible(), 'an incomplete branch page changed the directory layout');
  releaseBranchPage();
  await folder.getByRole('button', { name: '展开分支 feat/sidebar', exact: true }).waitFor();
  await folder.getByRole('button', { name: '收起分支 feat/refund', exact: true }).waitFor();
  check(await refundChat.isVisible() && await refundChat.getAttribute('aria-current') === 'page',
    'a second branch hid or unselected the previously visible Chat');
  check(await folderMenu.locator('..').getByText('3', { exact: true }).count() === 0,
    'directory still displayed the sole branch Chat count in a multi-branch layout');

  await closeFolder.click();
  const beforeBranchPages = descendantCalls(await getCalls());
  branchPageGate = holdBranchPage();
  const pendingBranchPage = waitForBranchPage();
  await openFolder.click();
  await pendingBranchPage;
  check(await refundChat.count() === 0 && descendantCalls(await getCalls()) === beforeBranchPages,
    'opening the folder inferred a sole branch before reading all branch pages');
  releaseBranchPage();
  await folder.getByRole('button', { name: '展开分支 feat/sidebar', exact: true }).waitFor();
  const openRefundBranch = folder.getByRole('button', { name: '展开分支 feat/refund', exact: true });
  await openRefundBranch.waitFor();
  check(await refundChat.count() === 0, 'opening a multi-branch folder expanded a branch');
  await openRefundBranch.locator('..').getByText('feat/refund', { exact: true }).click();
  await refundChat.waitFor();

  await page.unroute(treeRoute);
  await refundBranch.waitFor({ state: 'detached', timeout: 15000 });
  await refundChat.waitFor();
  check(await refundChat.getAttribute('aria-current') === 'page', 'returning to one branch unselected the Chat');

  await page.request.get(page.url().replace(/\/$/, '') + '/update');
  await page.getByText('Codex历史回复 2', { exact: true }).waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: '排查退款重试逻辑 · 由终端管理', exact: true }).click();
  await page.getByText('Claude历史回复 2', { exact: true }).waitFor();
  check(await page.getByRole('textbox').count() === 0, 'local Claude still has a composer');
  await closeFolder.click();
  check(await refundChat.count() === 0, 'directory did not collapse its sole branch Chats');
  await openFolder.click();
  await refundChat.waitFor();
  await page.getByRole('button', { name: '切换主题', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.request.get(page.url().replace(/\/$/, '') + '/offline');
  await page.request.get(page.url().replace(/\/$/, '') + '/update');
  await page.getByText('本地会话同步暂不可用：来源设备离线', { exact: true }).waitFor({ timeout: 15000 });
  await page.request.get(page.url().replace(/\/$/, '') + '/online');
  await page.request.get(page.url().replace(/\/$/, '') + '/update');
  await page.getByText('Claude历史回复 4', { exact: true }).waitFor({ timeout: 15000 });
  const calls = await (await page.request.get(page.url().replace(/\/$/, '') + '/calls')).json();
  check(calls.every(call => call.method === 'GET') && controlRequests.every(method => method === 'GET'),
    'read-only viewing triggered a mutation');
  check(calls.every(call => !/composer|interaction|codex-models|directories|context|resume-command|queue/.test(call.path)), 'read-only panel started managed provider discovery');
  check(errors.length === 0, errors.join('\n'));
  return { passed: true, hierarchyIndent, minimumSidebarWidth: 260, providerAligned: true,
    folders: 2, lazyLayers: true, singleBranchFlattening: true, completeBranchPagination: true,
    providers: ['codex', 'claude-code'], nativeRefresh: true, mutationRequests: 0, browserErrors: errors.length };
})
