// playwright-cli -s=<fixture-session> run-code --filename=platform/bin/dsh-browser.check.mjs
(async page => {
  const check = (condition, reason) => { if (!condition) throw new Error(reason); };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.evaluate(() => localStorage.setItem('weacon-theme', 'light'));
  await page.reload();
  const before = await (await page.request.get(page.url().replace(/\/$/, '') + '/calls')).json();
  await page.getByRole('combobox', { name: 'DeepSeek Harness 模型与推理强度' }).click();
  await page.getByRole('menuitemcheckbox', { name: /^模型 B/ }).click();
  await page.getByRole('menuitemcheckbox', { name: '默认强度', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('dsh:fixture:two'));
  await page.getByRole('button', { name: /^拒\s*绝$/ }).click();
  await page.getByText('已处理', { exact: true }).waitFor();
  check(await page.getByText('计划详情：先检查仓库，再执行有针对性的验证。', { exact: true }).isVisible(), 'plan detail was lost');
  await page.getByRole('button', { name: '修改计划 先补充缺失的验证步骤' }).click();
  await page.getByRole('button', { name: '提交回答', exact: true }).click();
  await page.getByText('已回答', { exact: true }).waitFor();
  const all = await (await page.request.get(page.url().replace(/\/$/, '') + '/calls')).json();
  const calls = all.slice(before.length);
  check(calls.length === 3, 'each control must submit exactly once');
  check(calls[0].body.command === 'model' && calls[0].body.args.model === 'dsh:fixture:two', 'model route identity changed');
  check(calls[1].body.requestId === 'approval-fixture' && calls[1].body.decision === 'rejected', 'approval rejection was not explicit');
  check(calls[2].body.requestId === 'question-fixture' && calls[2].body.answers.q1 === '修改计划', 'native question id was not preserved');
  await page.getByRole('button', { name: '切换主题', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.setViewportSize({ width: 390, height: 844 });
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile layout overflows');
  check(errors.length === 0, 'browser errors: ' + errors.join('\n'));
  await page.screenshot({ path: '/tmp/weacon-dsh-browser/components-dark-mobile.png', fullPage: true });
  return { passed: true, requests: calls.length, viewport: '390x844', theme: 'dark', browserErrors: errors.length };
})
