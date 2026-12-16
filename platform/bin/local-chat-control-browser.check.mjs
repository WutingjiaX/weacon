// Use local-chats-browser.fixture.mjs, then playwright-cli run-code --filename=this-file.
(async page => {
	const check = (value, message) => { if (!value) throw new Error(message); };
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	let active = false;
	let available = true;
	let owner = true;
	let reply = 'accepted';
	let receipt = 'unknown';
	let deferNext = false;
	let releaseHeld;
	let heldReceived;
	const held = new Promise(resolve => { heldReceived = resolve; });
	const submissions = [];
	const queries = [];
	await page.route('**/api/tasks/chat/*/local-control**', async route => {
		const request = route.request();
		const id = request.url().match(/[?&]messageId=([0-9a-f-]+)/i)?.[1];
		let body;
		if (!owner) { await route.fulfill({ status: 403, json: { ok: false } }); return; }
		if (request.method() === 'POST') {
			const input = request.postDataJSON(); submissions.push(input);
			if (deferNext) {
				deferNext = false;
				heldReceived();
				await new Promise(resolve => { releaseHeld = resolve; });
				body = { ok: true, delivery: { messageId: input.messageId, status: 'accepted', queued: true } };
			} else body = { ok: reply === 'accepted', delivery: { messageId: input.messageId,
				status: reply, queued: reply === 'accepted', reason: reply === 'rejected' ? '运行轮次已变化，请刷新后重新发送' : '接收结果待确认' } };
		} else if (id) {
			queries.push(id); body = { ok: receipt === 'accepted', delivery: { messageId: id, status: receipt } };
		} else body = { ok: true, supported: available, active, canSend: available, canSteer: available && active,
			runId: 'a'.repeat(64), reason: available ? undefined : '来源设备暂不可用或 Agent 尚未支持本地续聊' };
		await route.fulfill({ json: body });
	});
	const selectChat = async () => {
		await page.getByRole('button', { name: '展开本地对话', exact: true }).click();
		await page.locator('[data-local-folder-id="folder-one"]').getByRole('button', { name: '展开目录 payments', exact: true }).click();
		await page.getByRole('button', { name: '完善退款异常处理 · 由终端管理', exact: true }).click();
	};
	await page.reload();
	await page.evaluate(() => { for (const key of ['weacon-local-draft:chat-codex', 'weacon-local-delivery:chat-codex']) sessionStorage.removeItem(key); localStorage.setItem('weacon-theme', 'light'); });
	await page.reload();
	await selectChat();
	const input = page.getByPlaceholder('输入消息');
	const cleared = () => page.waitForFunction(() => {
		const field = document.querySelector('textarea[placeholder="输入消息"]');
		return field && !field.disabled && field.value === '';
	});
	check(await input.getAttribute('class').then(value => value.includes('weacon-chat-composer')), 'local input bypassed the shared Composer');
	const frame = page.locator('div[style*="--composer-border"]').filter({ has: input });
	check(await frame.getByRole('button').count() === 2, 'composer contains controls beyond expand and send');
	await page.getByRole('button', { name: '展开输入框', exact: true }).click();
	await input.fill('expanded draft');
	await input.press('Enter');
	check(submissions.length === 0, 'expanded Enter sent instead of inserting a newline');
	await page.getByRole('button', { name: '收起输入框', exact: true }).click();

	const switchAway = async () => {
		const folder = page.locator('[data-local-folder-id="folder-two"]');
		const expand = folder.getByRole('button', { name: '展开目录 payments', exact: true });
		if (await expand.count()) await expand.click();
		await folder.getByRole('button', { name: '整理周报 · 由终端管理', exact: true }).click();
	};
	const switchBack = () => page.getByRole('button', { name: '完善退款异常处理 · 由终端管理', exact: true }).click();
	await input.fill('unsent draft');
	await switchAway(); await switchBack(); await input.waitFor();
	check(await input.inputValue() === 'unsent draft', 'switching chats lost the unsent draft');
	await page.reload(); await selectChat(); await input.waitFor();
	check(await input.inputValue() === 'unsent draft', 'reload lost the unsent draft');
	await input.fill('browser continuation');
	await page.getByRole('button', { name: '发送', exact: true }).click();
	await cleared();
	check(await input.inputValue() === '', 'accepted input was not cleared');
	check(submissions[0].intent === 'send', 'idle input did not use send');
	await page.reload(); await selectChat(); await input.waitFor();
	check(await input.inputValue() === '', 'reload resurrected an accepted draft');
	active = true;
	reply = 'unknown';
	await input.fill('browser insertion');
	await page.getByRole('button', { name: /^(加入队列|引导)$/ }).click({ modifiers: ['Meta'] });
	await page.waitForFunction(() => Boolean(sessionStorage.getItem('weacon-local-delivery:chat-codex')));
	check(submissions[1].intent === 'steer', 'active input did not use steer');
	check(await input.isEditable(), 'pending receipt prevented composing the next draft');
	check(await page.getByRole('alert').count() === 0, 'normal pending input rendered a warning banner');
	check(await page.getByRole('button', { name: '查询接收结果', exact: true }).count() === 0, 'receipt controls remained below the composer');
	const originalId = submissions[1].messageId;
	const recovered = page.waitForResponse(response => response.url().includes(`messageId=${originalId}`));
	await page.reload();
	await selectChat();
	receipt = 'accepted';
	await cleared();
	await recovered;
	check(queries.at(-1) === originalId, 'reload lost the stable message identity');
	check(submissions.length === 2, 'receipt recovery re-sent the prompt');
	check(await input.inputValue() === '', 'confirmed recovered input was not cleared');

	reply = 'rejected';
	await input.fill('rejected draft');
	await page.getByRole('button', { name: /^(加入队列|引导)$/ }).click({ modifiers: ['Meta'] });
	await page.getByText('运行轮次已变化，请刷新后重新发送', { exact: true }).waitFor();
	check(await input.inputValue() === 'rejected draft', 'rejection cleared the draft');
	await page.reload(); await selectChat(); await input.waitFor();
	check(await input.inputValue() === 'rejected draft', 'reload lost the rejected draft');
	await switchAway(); await switchBack(); await input.waitFor();
	check(await input.inputValue() === 'rejected draft', 'switching chats lost the rejected draft');

	deferNext = true;
	await input.fill('identical newer draft');
	await page.getByRole('button', { name: /^(加入队列|引导)$/ }).click({ modifiers: ['Meta'] });
	await held;
	check(await page.getByRole('alert').count() === 0, 'sending rendered a redundant warning banner');
	check(await page.getByRole('button', { name: '查询接收结果', exact: true }).count() === 0, 'sending rendered receipt buttons');
	check(await input.isEditable(), 'sending disabled the whole editor');
	check((await page.getByRole('button', { name: '发送', exact: true }).getAttribute('class')).includes('ant-btn-loading'), 'pending delivery did not use the shared send button loading state');
	await page.screenshot({ path: '/tmp/weacon-local-composer-sending.png' });
	const oldId = submissions.at(-1).messageId;
	receipt = 'unknown';
	await switchAway(); await switchBack();
	await page.getByRole('button', { name: '发送', exact: true }).click();
	await page.getByRole('button', { name: '已在终端核对，继续输入', exact: true }).click();
	receipt = 'unknown';
	reply = 'unknown';
	await input.fill('identical newer draft');
	await page.getByRole('button', { name: /^(加入队列|引导)$/ }).click({ modifiers: ['Meta'] });
	await page.waitForFunction(() => Boolean(sessionStorage.getItem('weacon-local-delivery:chat-codex')));
	const newId = submissions.at(-1).messageId;
	check(oldId !== newId, 'new submission reused the old message identity');
	const oldResponse = page.waitForResponse(response => response.request().method() === 'POST' && response.request().postDataJSON()?.messageId === oldId);
	releaseHeld(); await (await oldResponse).finished();
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	const stored = await page.evaluate(() => ({ pending: JSON.parse(sessionStorage.getItem('weacon-local-delivery:chat-codex')), draft: JSON.parse(sessionStorage.getItem('weacon-local-draft:chat-codex')) }));
	check(stored.pending?.messageId === newId, 'a late ACK removed the newer pending message');
	check(stored.draft?.text === 'identical newer draft', 'a late ACK cleared a newer same-text draft');
	receipt = 'accepted';
	await cleared();
	check(await input.inputValue() === '', 'accepted newer message did not clear its draft');
	check(submissions.length === 5, 'draft or receipt recovery re-sent a message');

	reply = 'accepted';
	await input.fill('active ordinary next turn');
	await page.getByRole('button', { name: '加入队列', exact: true }).click();
	await cleared();
	check(submissions.at(-1).intent === 'send', 'ordinary running submission unexpectedly steered');
	check(submissions.length === 6, 'native queue was not reached exactly once');
	await input.fill('keyboard queue');
	await input.press('Shift+Enter');
	check(submissions.length === 6, 'Shift Enter should insert a newline');
	await input.press('Enter');
	await cleared();
	check(submissions.at(-1).intent === 'send', 'Enter bypassed ordinary sending');
	check(submissions.length === 7, 'keyboard submission duplicated');
	await page.setViewportSize({ width: 1280, height: 900 });
	await input.fill('继续完善退款异常处理');
	await page.screenshot({ path: '/tmp/weacon-local-composer-desktop.png' });
	await page.getByRole('button', { name: '切换主题', exact: true }).click();
	await page.setViewportSize({ width: 700, height: 900 });
	await page.waitForFunction(() => {
		const field = document.querySelector('textarea.weacon-chat-composer');
		const rgb = field && getComputedStyle(field).color.match(/[0-9.]+/g)?.map(Number);
		return document.documentElement.dataset.theme === 'dark' && rgb?.[0] > 150;
	});
	await page.screenshot({ path: '/tmp/weacon-local-composer-narrow.png' });
	check(await input.isVisible(), 'narrow view lost the shared composer');
	const box = await input.boundingBox();
	check(box && box.width > 200, 'narrow input has no usable editing area');
	await page.setViewportSize({ width: 1280, height: 900 });

	available = false;
	await page.reload();
	await selectChat();
	await input.waitFor();
	check(await input.isDisabled(), 'old or unavailable Agent allowed editing');
	check(await page.getByRole('button', { name: '发送', exact: true }).isDisabled(), 'old Agent allowed sending');
	await page.getByRole('button', { name: '发送', exact: true }).hover();
	await page.getByRole('tooltip').getByText('来源设备暂不可用或 Agent 尚未支持本地续聊', { exact: true }).waitFor();
	owner = false;
	await page.reload();
	await selectChat();
	await page.getByText('Codex历史回复 1', { exact: false }).first().waitFor();
	check(await input.count() === 0, 'non-owner exposed a local composer');
	check(errors.length === 0, errors.join('\n'));
	return { submissions: submissions.length, receiptRecovered: queries.includes(originalId), errors };
})
