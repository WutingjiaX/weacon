// Passive local sessions show history, with no Composer or control requests.
(async page => {
  const errors = []; const controls = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/tasks/chat/*/local-control**', async route => {
    controls.push(route.request().url()); await route.fulfill({ status: 403, json: { ok: false } });
  });
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.reload();
  await page.getByRole('button', { name: '展开本地对话', exact: true }).click();
  await page.locator('[data-local-folder-id="folder-one"]').getByRole('button', { name: '展开目录 payments', exact: true }).click();
  const results = [];
  for (const [label, chatId] of [['排查退款重试逻辑', 'chat-claude'], ['Pi 原生对话', 'chat-pi']]) {
    await page.getByRole('button', { name: label + ' · 由终端管理', exact: true }).click();
    await page.getByText(chatId === 'chat-claude' ? 'Claude历史回复 1' : 'Codex历史回复 1', { exact: true }).waitFor();
    if (await page.getByRole('textbox').count()) throw new Error('local readonly session still has an input');
    if (await page.getByRole('button', { name: /^(发送|加入队列|引导)$/ }).count()) throw new Error('local readonly session has a send control');
    results.push({ chatId, historyVisible: true, composer: false });
  }
  if (controls.length || errors.length) throw new Error(JSON.stringify({ controls, errors }));
  return { results, controlRequests: controls.length, errors };
})
