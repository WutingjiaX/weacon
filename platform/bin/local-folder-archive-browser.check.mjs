// Run against local-chat-reveal-browser.fixture.mjs with playwright-cli run-code.
(async page => {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const base = page.url().split('/').slice(0, 3).join('/');
  const calls = async () => (await page.request.get(`${base}/calls`)).json();
  const archivedCalls = rows => rows.filter(r => r.query?.archived === 'true');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/?task=task-a&chat=chat-a`);
  await page.locator('[data-task-chat-id="chat-a"]').waitFor();
  const folder = page.locator('[data-local-chat-tree]:not([data-archived-local-folders]) [data-local-folder-id="folder-a"]');
  check(archivedCalls(await calls()).length === 0, 'closed archive section loaded history');
  check(await page.getByRole('button', { name: /归档本地目录/ }).count() === 0, 'a separate local archive button remains');
  check(await page.getByRole('button', { name: '展开归档任务', exact: true }).count() === 1, 'shared archive footer missing');

  // Both context menu and ellipsis expose the operation, without collapsing the row.
  await folder.getByText('payments', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '归档目录' }).waitFor();
  await page.getByRole('textbox', { name: '正文输入' }).click();
  await page.getByRole('menuitem', { name: '归档目录' }).waitFor({ state: 'hidden' });
  await folder.getByRole('button', { name: '更多目录操作', exact: true }).click();
  const archiveMenu = page.getByRole('menuitem', { name: '归档目录' });
  await archiveMenu.waitFor();
  const triggerBox = await folder.getByRole('button', { name: '更多目录操作', exact: true }).boundingBox();
  const menuBox = await archiveMenu.boundingBox();
  check(triggerBox && menuBox && menuBox.x <= triggerBox.x + triggerBox.width
    && menuBox.x + menuBox.width >= triggerBox.x && menuBox.y >= triggerBox.y + triggerBox.height - 1,
    'ellipsis menu is not anchored below its button');
  await page.getByRole('menuitem', { name: '归档目录' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /取\s*消/ }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  check((await calls()).every(r => r.method !== 'POST'), 'cancel triggered an archive');
  check(await folder.getByRole('button', { name: '收起目录 payments', exact: true }).count() === 1, 'menu click collapsed folder');

  // A failed mutation keeps the dialog and active folder; retry uses the same ID.
  let fail = true;
  await page.route('**/api/tasks/local-folders/*/archive', async route => {
    if (fail) { fail = false; await route.fulfill({status:503, json:{ok:false,error:'归档测试失败'}}); }
    else await route.continue();
  });
  await folder.getByText('payments', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '归档目录' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /归\s*档/, exact: true }).click();
  await page.getByText('归档测试失败', { exact: true }).waitFor();
  check(await folder.count() === 1, 'failed archive removed active folder');
  await page.getByRole('dialog').getByRole('button', { name: /归\s*档/, exact: true }).click();
  await folder.waitFor({ state: 'detached' });
  await page.unroute('**/api/tasks/local-folders/*/archive');
  const expand = page.getByRole('button', { name: '展开归档任务', exact: true });
  if (await expand.count()) await expand.click();
  const archivedFolder = page.locator('[data-archived-local-folders] [data-local-folder-id="folder-a"]');
  await archivedFolder.waitFor();
  const afterAllTasks = await archivedFolder.evaluate(folder => [...document.querySelectorAll('[data-managed-task]')]
    .every(task => Boolean(task.compareDocumentPosition(folder) & Node.DOCUMENT_POSITION_FOLLOWING)));
  check(afterAllTasks, 'local archives are not below all regular and archived Tasks');
  check(await page.locator('[data-managed-task="archived"]').count() === 1, 'shared footer did not expand archived Tasks');
  check(await archivedFolder.getByText('11/30 16:20 归档', { exact: true }).count() === 1, 'archive timestamp missing');
  check(await archivedFolder.getByRole('button', { name: '更多目录操作', exact: true }).count() === 0, 'archived folder can be archived again');
  await archivedFolder.getByRole('button', { name: '展开目录 payments', exact: true }).click();
  await archivedFolder.getByRole('button', { name: '展开分支 main', exact: true }).click();
  await archivedFolder.locator('[data-task-chat-id="chat-a"]').waitFor();
  await archivedFolder.getByRole('button', { name: 'chat-a · 由终端管理', exact: true }).click();
  const before = archivedCalls(await calls()).length;
  await page.getByRole('button', { name: /^收起归档任务/ }).click();
  await page.waitForTimeout(5300);
  check(archivedCalls(await calls()).length === before, 'collapsed archive section kept polling');
  check(await page.locator('[data-managed-task="archived"]').count() === 0, 'shared footer did not collapse archived Tasks');

  // Fresh deep links reveal archived ancestors and preserve the selected Chat.
  await page.reload();
  await page.locator('[data-archived-local-folders] [data-task-chat-id="chat-a"]').waitFor();
  check(await page.locator('[data-task-chat-id="chat-a"] [aria-current="page"]').count() === 1, 'archived deep link lost selection');
  // Same path creates an independent active folder; archived siblings remain intact.
  await page.request.get(`${base}/new-session`);
  await page.getByRole('button', { name: '展开本地对话', exact: true }).click();
  await page.locator('[data-local-folder-id="folder-next"]').waitFor({ timeout: 10000 });
  check(await page.locator('[data-local-folder-id="folder-a"]').count() === 1, 'new session replaced archived folder');
  await page.goto(`${base}/?task=task-next&chat=chat-next`);
  await page.locator('[data-task-chat-id="chat-next"]').waitFor();
  check(await page.getByRole('button', { name: '展开归档任务', exact: true }).count() === 1, 'new active link opened archive section');
  check(errors.length === 0, errors.join('; '));
  return { ok: true, checks: ['single archive footer', 'local archives after all Tasks', 'context menu', 'ellipsis', 'cancel', 'failure retry', 'lazy archives', 'timestamp', 'archive collapse stops polling', 'archived deep link', 'new active generation'], browserErrors: errors.length };
})
