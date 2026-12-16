// playwright-cli -s=local-chat-reveal run-code --filename=platform/bin/local-chat-reveal-browser.check.mjs
(async page => {
  const check = (value, message) => { if (!value) throw new Error(message); };
  const base = page.url().split('/').slice(0, 3).join('/');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const openA = () => page.goto(`${base}/?task=task-a&chat=chat-a`);
  const targetA = page.locator('[data-task-chat-id="chat-a"]');
  const complete = () => page.locator('[data-tree-sidebar][data-reveal-pending="false"]').waitFor();
  const treeRoute = '**/api/tasks/local-tree?**';

  // Opening a DevBox must not block ordinary tasks or reserve space for an empty group.
  await page.goto(`${base}/`);
  const sidebar = page.locator('[data-tree-sidebar]');
  const ordinary = sidebar.locator('[data-managed-task="active"]');
  const openGroup = sidebar.getByRole('button', { name: '展开本地对话', exact: true });
  const noPlaceholder = async () => (await sidebar.getByText(/本地对话|加载中/).count()) === 0
    && (await sidebar.locator('[data-local-chat-tree], [aria-busy="true"], .ant-spin').count()) === 0;
  let respondEmpty;
  const emptyGate = new Promise(resolve => { respondEmpty = resolve; });
  const emptyFolders = async route => {
    await emptyGate;
    await route.fulfill({ json: { ok: true, items: [], nextCursor: null } });
  };
  await page.route(treeRoute, emptyFolders);
  const pendingFolders = page.waitForRequest(request => request.url().includes('level=folders'));
  await page.getByRole('button', { name: '展开开发机', exact: true }).click();
  await pendingFolders;
  check(await ordinary.isVisible() && await noPlaceholder(), 'pending folders blocked tasks or showed a placeholder');
  const emptyResponse = page.waitForResponse(treeRoute);
  respondEmpty();
  await emptyResponse;
  await page.unroute(treeRoute, emptyFolders);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  check(await ordinary.isVisible() && await noPlaceholder(), 'empty folders rendered a local group or hint');
  await openGroup.waitFor({ timeout: 10000 });
  check(await openGroup.evaluate(button => Boolean(button.compareDocumentPosition(document.querySelector('[data-managed-task="active"]'))
    & Node.DOCUMENT_POSITION_FOLLOWING)), 'local group was not inserted above ordinary tasks');
  const beforeOpen = (await (await page.request.get(`${base}/calls`)).json()).length;
  await openGroup.click();
  check(await sidebar.locator('[data-local-folder-id]').count() === 27, 'opening the group did not reuse the complete folder list');
  check((await (await page.request.get(`${base}/calls`)).json()).length === beforeOpen, 'opening the group reloaded local data');
  await page.getByRole('button', { name: '收起开发机', exact: true }).click();
  check(await noPlaceholder(), 'closing the device retained the local group');

  await openA();
  await targetA.waitFor(); await complete();
  check(await targetA.locator('[aria-current="page"]').count() === 1, 'target Chat is not selected');
  const inViewport = await targetA.evaluate(row => {
    const a = row.getBoundingClientRect(), b = row.closest('aside').getBoundingClientRect();
    return a.top >= b.top && a.bottom <= b.bottom;
  });
  check(inViewport, 'target Chat was not scrolled into the sidebar viewport');
  const calls = await (await page.request.get(`${base}/calls`)).json();
  check(calls.some(call => call.query.after === '20'), 'folder pagination was not followed');
  check(calls.some(call => call.query.level === 'chats' && call.query.after === '2'), 'target on a later Chat page is missing');
  check(calls.filter(call => call.query.level === 'branches').every(call => call.query.folderId === 'folder-a'), 'unrelated folders were expanded');
  check(calls.filter(call => call.query.level === 'chats').every(call => call.query.taskId === 'task-a'), 'unrelated branches were expanded');

  await page.getByRole('button', { name: '收起分支 main', exact: true }).click();
  await page.waitForTimeout(5300);
  check(await targetA.count() === 0, 'polling reopened the manually collapsed branch');

  const singleBranch = async route => {
    const url = route.request().url();
    if (!url.includes('level=branches') || !url.includes('folderId=folder-b')) {
      await route.continue();
      return;
    }
    await route.fulfill({ response: await route.fetch({ url: `${url}&after=1` }) });
  };
  await page.route(treeRoute, singleBranch);
  const targetB = page.locator('[data-task-chat-id="chat-b"]');
  await page.getByRole('button', { name: '打开另一对话', exact: true }).click();
  await targetB.waitFor(); await complete();
  check(await targetB.locator('[aria-current="page"]').count() === 1, 'single-branch Chat was not selected by its deep link');
  check(await page.locator('[data-local-folder-id="folder-b"]').getByRole('button', { name: /分支 main/ }).count() === 0,
    'deep link rendered an extra branch row in the single-branch folder');
  await page.goBack();
  await targetA.waitFor(); await complete();
  await page.goForward();
  await targetB.waitFor(); await complete();
  await page.reload();
  await targetB.waitFor(); await complete();
  await page.unroute(treeRoute, singleBranch);

  // Delayed children: focus remains in the editor; a manual collapse cancels
  // the pending reveal, even if its final page returns after unmount.
  let release;
  let blocked = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(treeRoute, async route => {
    const url = route.request().url();
    if (url.includes('level=chats') && url.includes('taskId=task-a')) { blocked = true; await gate; }
    try { await route.continue(); } catch { /* cancelled by collapse */ }
  });
  await openA();
  await page.getByRole('button', { name: '收起分支 main', exact: true }).waitFor();
  const input = page.getByRole('textbox', { name: '正文输入' });
  await input.focus();
  check(blocked, 'delayed child layer was not requested');
  await page.getByRole('button', { name: '收起分支 main', exact: true }).click();
  release(); await page.unroute(treeRoute); await complete();
  check(await targetA.count() === 0, 'late children restored a cancelled reveal');
  await page.getByRole('button', { name: '收起开发机', exact: true }).click();
  await page.getByRole('button', { name: '展开开发机', exact: true }).click();
  await page.getByRole('button', { name: '展开本地对话', exact: true }).click();
  await page.getByRole('button', { name: '展开目录 payments', exact: true }).first().waitFor();
  check(await page.getByRole('button', { name: '收起目录 payments', exact: true }).count() === 0, 'reopening device replayed a consumed reveal');

  // A failed layer keeps its retry control and the same pending navigation.
  let fail = true;
  await page.route(treeRoute, async route => {
    if (route.request().url().includes('level=branches') && fail) {
      fail = false; await route.fulfill({ status: 503, json: { ok: false, error: '定位加载测试失败' } });
    } else await route.continue();
  });
  await openA();
  await page.getByText('定位加载测试失败', { exact: true }).waitFor();
  await input.focus();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await input.focus();
  await targetA.waitFor(); await complete();
  check(await input.evaluate(el => document.activeElement === el), 'reveal stole editor focus');
  await page.unroute(treeRoute);
  check(errors.length === 0, `page errors: ${errors.join('; ')}`);
  return { ok: true, checks: ['single- and multi-branch deep links', 'pagination', 'selection', 'scroll', 'ancestor-only loading', 'manual collapse', 'back/forward', 'refresh', 'cancellation', 'retry', 'editor focus'] };
})
