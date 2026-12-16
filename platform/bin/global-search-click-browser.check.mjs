// Run against global-search-browser.fixture.mjs with playwright-cli run-code --filename=...
async (page) => {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const path = '/tmp/weacon-workspace-recent-sessions.csv';
  const origin = page.url().split('/').slice(0, 3).join('/');
  await page.route('**/api/search?*', async (route) => {
    const params = Object.fromEntries(route.request().url().split('?')[1].split('&').map(pair => pair.split('=').map(decodeURIComponent)));
    const q = params.q;
    const chat = { id: 'hover-regression', title: '部署 weacon', taskId: 'task', taskName: 'Weacon 线上部署', href: '/tasks?task=task&chat=hover-regression' };
    const results = params.source === 'files' ? ['devbox', 'local'].map(agentId => ({
      id: `${agentId}:${q}`, type: 'file', title: q.split('/').at(-1), subtitle: agentId, href: '/download',
      file: { agentId, deviceType: agentId, path: q, size: 2131 },
    })) : params.source === 'content' ? [317, 319, 322].map(lineNumber => ({
      id: `${chat.id}:${lineNumber}`, type: 'message', title: chat.title, href: chat.href, chat, lineNumber,
      snippet: `聊天记录中的文件路径 ${q}`,
    })) : [];
    await route.fulfill({ json: { ok: true, query: q, results, warnings: [], hasMore: false } });
  });
  await page.setViewportSize({ width: 1600, height: 1100 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByLabel('全局搜索', { exact: true }).click();
  await page.getByRole('combobox').fill(path);
  await page.locator('.cm-content').waitFor();
  const modal = page.locator('.ant-modal');
  const chat = page.locator('[data-search-key="chat:hover-regression"]');
  const localFile = page.locator('[data-search-key^="machine:local/"]');
  const calls = () => page.request.get(`${origin}/calls`).then(r => r.json());
  await page.evaluate(async () => {
    await new Promise(resolve => setTimeout(resolve, 300));
    window.__clickEditor = document.querySelector('.cm-editor');
    const content = document.querySelector('.cm-content');
    content.tabIndex = 0;
    content.focus();
    document.querySelector('.cm-scroller').scrollTop = 100;
  });
  const beforeCalls = (await calls()).length;
  const selected = await page.locator('[data-search-key][aria-selected="true"]').getAttribute('data-search-key');
  for (const row of [chat, localFile]) {
    await row.hover();
    await row.focus();
    check(await page.locator('[data-search-key][aria-selected="true"]').getAttribute('data-search-key') === selected, 'hover/focus changed selection');
    check(await modal.evaluate(el => Math.round(el.getBoundingClientRect().width)) === 1120, 'hover/focus resized the modal');
    check(await page.evaluate(() => window.__clickEditor === document.querySelector('.cm-editor') && document.querySelector('.cm-scroller').scrollTop >= 100), 'hover/focus lost editor or scroll');
  }
  check((await calls()).length === beforeCalls, 'hover/focus must not refetch the preview');
  await page.screenshot({ path: 'output/global-file-search/click-hover-stable.png' });
  const startSampling = () => modal.evaluate(el => {
    window.__widthSamples = [];
    const start = performance.now();
    const sample = () => {
      window.__widthSamples.push(el.getBoundingClientRect().width);
      if (performance.now() - start < 500) requestAnimationFrame(sample);
    };
    sample();
  });
  const finishSampling = async (expected) => {
    await page.waitForTimeout(550);
    const samples = await page.evaluate(() => window.__widthSamples);
    check(samples.some(width => width > 761 && width < 1119), 'width change did not animate through intermediate sizes');
    check(await modal.evaluate(el => Math.round(el.getBoundingClientRect().width)) === expected, 'modal ended at the wrong width');
    return { min: Math.min(...samples), max: Math.max(...samples), intermediate: samples.filter(width => width > 761 && width < 1119).length };
  };
  await startSampling();
  await chat.click();
  const shrink = await finishSampling(760);
  check(await page.getByRole('region', { name: '文件预览', exact: true }).count() === 0, 'Chat click did not leave the preview');
  await startSampling();
  await localFile.click();
  await page.locator('.cm-content').waitFor();
  const grow = await finishSampling(1120);
  check(await page.getByRole('region', { name: '文件预览', exact: true }).innerText().then(text => text.includes('local')), 'file click did not switch machines');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check(await modal.evaluate(el => getComputedStyle(el).transitionDuration.split(',').every(duration => parseFloat(duration) === 0)), 'reduced motion must disable resizing animation');
  await page.screenshot({ path: 'output/global-file-search/click-local-preview.png' });
  return { passed: true, shrink, grow, checks: ['hover and focus preserve selection, editor, scroll and requests', 'Chat click closes preview', 'file click switches preview', 'width animates in both directions', 'reduced motion'] };
}
