// Run against temporary-chat-browser.fixture.mjs using playwright-cli run-code.
async page => {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const state = () => page.request.get(page.url().split('/').slice(0, 3).join('/') + '/calls').then(response => response.json());
  const main = id => page.locator(`[data-chat-search-panel="${id}"]`);
  const temporary = id => page.locator(`[data-temporary-chat-main="${id}"]:visible`);
  const shortcut = id => main(id).getByRole('button', { name: '侧边对话', exact: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => {
    localStorage.setItem('weacon.right-panel.open', '0');
    localStorage.setItem('weacon.right-panel.tab', 'file');
    localStorage.setItem('temporary-fixture-main', 'main-a');
  });
  await page.reload();
  await shortcut('main-a').waitFor();
  check(await page.getByRole('button', { name: '展开右侧栏', exact: true }).isVisible(), 'drawer should start closed');
  await shortcut('main-a').click();
  await temporary('main-a').locator('textarea.weacon-chat-composer').waitFor();
  check(await page.getByRole('tab', { name: '临时对话', exact: true }).getAttribute('aria-selected') === 'true', 'shortcut did not select temporary tab');
  const first = await state();
  check(first.slots['main-a'].current.provider === 'claude-code', 'auto-created chat must inherit Claude');
  check(first.calls.filter(call => call.method === 'POST' && call.path.endsWith('/temporary-chat')).length === 1, 'first shortcut should create once');
  check(await temporary('main-a').getByRole('button', { name: '侧边对话', exact: true }).count() === 0, 'sidebar should not recursively expose the shortcut');
  const spacing = await temporary('main-a').evaluate(panel => {
    const toolbar = panel.firstElementChild;
    const button = toolbar.querySelector('button').getBoundingClientRect();
    const rect = toolbar.getBoundingClientRect();
    const tabs = panel.closest('.ant-tabs') || panel.parentElement.parentElement.parentElement.parentElement.querySelector('.ant-tabs-nav');
    return { top: button.top - rect.top, bottom: rect.bottom - button.bottom,
      tabMargin: tabs ? getComputedStyle(tabs).marginBottom : null };
  });
  check(Math.abs(spacing.top - spacing.bottom) <= 1, 'new-chat toolbar padding should be balanced');
  const input = temporary('main-a').locator('textarea.weacon-chat-composer');
  await input.fill('保留侧边历史'); await input.press('Enter');
  await temporary('main-a').getByText('已收到：保留侧边历史', { exact: true }).waitFor();
  await input.fill('保留草稿');
  await page.getByRole('tab', { name: 'Git', exact: true }).click();
  await shortcut('main-a').click();
  await temporary('main-a').getByText('已收到：保留侧边历史', { exact: true }).waitFor();
  check(await input.inputValue() === '保留草稿', 'reopening replaced the draft');
  await page.getByRole('button', { name: '收起右侧栏', exact: true }).click();
  await page.getByRole('button', { name: '主对话 B（Codex）', exact: true }).click();
  await shortcut('main-b').click();
  await temporary('main-b').locator('textarea.weacon-chat-composer').waitFor();
  const second = await state();
  check(second.slots['main-b'].current.provider === 'codex', 'auto-created chat must inherit Codex');
  check(second.slots['main-a'].current.chat_id === first.slots['main-a'].current.chat_id, 'switching main replaced A');
  check(second.calls.filter(call => call.method === 'POST' && call.path.endsWith('/temporary-chat')).length === 2, 'reopening must not reset existing history');
  await main('main-b').locator('textarea.weacon-chat-composer').fill('运行时检查按钮位置');
  await main('main-b').locator('textarea.weacon-chat-composer').press('Enter');
  await main('main-b').getByText('运行中', { exact: true }).waitFor();
  const position = await main('main-b').locator('.weacon-chat-header').evaluate(header => {
    const button = header.querySelector('[aria-label="侧边对话"]').getBoundingClientRect();
    const tag = [...header.querySelectorAll('.ant-tag')].find(node => node.textContent.includes('运行中')).getBoundingClientRect();
    return { button: button.toJSON(), tag: tag.toJSON() };
  });
  check(position.button.left >= position.tag.right, 'shortcut should follow the running tag');
  await page.getByRole('button', { name: '收起右侧栏', exact: true }).click();
  await page.setViewportSize({ width: 375, height: 568 });
  await shortcut('main-b').click();
  await temporary('main-b').locator('textarea.weacon-chat-composer').waitFor();
  check((await state()).slots['main-b'].current.chat_id === second.slots['main-b'].current.chat_id, 'mobile reopening replaced existing history');
  check(errors.length === 0, errors.join('\n'));
  console.log(JSON.stringify({ result: 'passed', checks: ['closed drawer', 'temporary tab', 'automatic create', 'preserve history and draft', 'main-chat isolation', 'running tag position', 'mobile drawer'], spacing }));
}
