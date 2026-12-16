// Run with playwright-cli run-code --filename=bin/temporary-chat-browser.check.mjs after opening the fixture.
async page => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const report = [];
  const panel = () => page.locator('[data-temporary-chat-main]:visible');
  const field = () => panel().locator('textarea.weacon-chat-composer:visible');
  const create = () => page.getByRole('button', { name: /创建临时对话/ });
  const calls = () => page.request.get(page.url().split('/').slice(0, 3).join('/') + '/calls').then((response) => response.json());
  const chooseMain = async (name, id) => {
    await page.getByRole('button', { name, exact: true }).click();
    if (id) await page.locator(`[data-temporary-chat-main="${id}"]:visible`).waitFor();
  };
  const send = async (text) => {
    await field().fill(text);
    await field().press('Enter');
    await panel().getByText(`已收到：${text}`, { exact: true }).waitFor();
  };
  const center = async (label) => {
    await create().waitFor();
    const rects = await create().evaluate((button) => ({ button: button.getBoundingClientRect().toJSON(), empty: button.closest('[data-temporary-chat-empty]').getBoundingClientRect().toJSON() }));
    assert(Math.abs(rects.button.x + rects.button.width/2 - rects.empty.x - rects.empty.width/2) < 1, `${label}: create button is not horizontally centered`);
    assert(Math.abs(rects.button.y + rects.button.height/2 - rects.empty.y - rects.empty.height/2) < 1, `${label}: create button is not vertically centered`);
    assert(await page.getByRole('combobox', { name: '新对话 Agent' }).count() === 0, 'Agent selector should be absent');
    report.push({label,rects});
  };
  const checkWidth = async (label) => {
    await page.waitForFunction(() => {
      const input = [...document.querySelectorAll('[data-temporary-chat-main] textarea.weacon-chat-composer')].find((node) => node.getClientRects().length);
      const rect = input?.getBoundingClientRect();
      return rect && rect.left >= 0 && rect.right <= innerWidth + 1;
    });
    const geometry = await field().evaluate((input) => {
      const content = input.closest('[data-chat-search-panel]');
      return { viewport: innerWidth, document: document.documentElement.scrollWidth, panel: content?.clientWidth, content: content?.scrollWidth, input: input.getBoundingClientRect().toJSON() };
    });
    assert(geometry.document <= geometry.viewport+1, `${label}: viewport overflow ${JSON.stringify(geometry)}`);
    assert(geometry.content <= geometry.panel+1, `${label}: chat overflow ${JSON.stringify(geometry)}`);
    assert(geometry.input.bottom <= (await page.viewportSize()).height+1, `${label}: input below viewport`);
    report.push({label,geometry});
  };
  await page.setViewportSize({width:1280,height:720});
  const initialTemporaryReads=(await calls()).calls.filter((call)=>call.path.endsWith('/temporary-chat')).length;
  await page.getByText('请先在左侧选择一个主对话，再创建临时对话。', {exact:true}).waitFor();
  assert((await calls()).calls.filter((call)=>call.path.endsWith('/temporary-chat')).length===initialTemporaryReads, 'board must not query a Task-scoped temporary slot');
  await chooseMain('主对话 A（Claude）','main-a');
  await center('Claude desktop empty');
  await page.screenshot({path:'/tmp/weacon-temporary-chat-artifacts/chat-scoped-empty-desktop.png'});
  await create().click(); await field().waitFor();
  assert(await page.locator('textarea.weacon-chat-composer:visible').count() === 2, 'main and temporary composers must both be visible');
  await send('A 独立临时历史');
  await field().fill('A 未发送草稿');
  const stateA=await calls();
  assert(stateA.slots['main-a'].current.provider==='claude-code','A temporary must inherit Claude');
  await chooseMain('主对话 B（Codex）','main-b');
  await center('Codex desktop empty');
  assert(await panel().getByText('已收到：A 独立临时历史',{exact:true}).count()===0,'switching main must hide A history immediately');
  await create().click(); await field().waitFor();
  await send('B 独立临时历史');
  assert((await calls()).slots['main-b'].current.provider==='codex','B temporary must inherit Codex');
  await chooseMain('主对话 A（Claude）','main-a');
  await panel().getByText('已收到：A 独立临时历史',{exact:true}).waitFor();
  assert(await field().inputValue()==='A 未发送草稿','switching mains must preserve temporary drafts');
  assert(await panel().getByText('已收到：B 独立临时历史',{exact:true}).count()===0,'B history leaked into A');
  await checkWidth('Claude desktop sidebar');
  await page.screenshot({path:'/tmp/weacon-temporary-chat-artifacts/chat-scoped-main-a.png'});
  await page.getByRole('button',{name:/新建对话/}).click(); await field().waitFor();
  assert(await field().inputValue()==='','reset must clear A draft');
  assert(await panel().getByText('已收到：A 独立临时历史',{exact:true}).count()===0,'reset must clear A history');
  await chooseMain('主对话 B（Codex）','main-b');
  await panel().getByText('已收到：B 独立临时历史',{exact:true}).waitFor();
  await page.reload();
  await panel().getByText('已收到：B 独立临时历史',{exact:true}).waitFor();
  await checkWidth('Codex desktop restored');
  await page.setViewportSize({width:375,height:568});
  await checkWidth('Codex mobile 375x568');
  await page.screenshot({path:'/tmp/weacon-temporary-chat-artifacts/chat-scoped-codex-mobile.png'});
  // The drawer covers the main controls on mobile; trigger the same React button handler.
  await page.getByRole('button',{name:'主对话 C（Claude）',exact:true}).evaluate((button)=>button.click());
  await page.locator('[data-temporary-chat-main="main-c"]:visible').waitFor();
  await center('Claude mobile empty');
  await page.screenshot({path:'/tmp/weacon-temporary-chat-artifacts/chat-scoped-empty-mobile.png'});
  await create().click(); await field().waitFor(); await send('C 移动端独立临时历史');
  await checkWidth('Claude mobile 375x568');
  assert((await calls()).slots['main-b'].current.chat_id==='temporary-main-b-1','resetting A or creating C changed B');
  await page.setViewportSize({width:1280,height:720});
  const cwdKey=(task)=>`weacon:chat-working-directory:v2:${task}`;
  const draftKey=(task,chat)=>`weacon:chat-composer-draft:v1:${task}:${chat}`;
  await page.evaluate(({a,b})=>{
    localStorage.setItem(a,'entry-a-only');localStorage.setItem(b,'owner-b-src');
  },{a:cwdKey('fixture-task'),b:cwdKey('fixture-task-b')});
  for (const [mainId,provider] of [['main-d','Claude'],['main-e','Codex']]) {
    await chooseMain(`A 树打开 B ${provider}`,mainId);
    await create().click();await field().waitFor();
    const tempId=(await calls()).slots[mainId].current.chat_id;
    await page.waitForFunction(({id})=>document.querySelector(`[data-chat-search-panel="${id}"] .chat-working-directory`)?.textContent?.includes('owner-b-'),{id:tempId});
    const composerCalls=(await calls()).calls.filter((call)=>call.path.startsWith(`/api/tasks/chat/${tempId}/composer?`));
    assert(composerCalls.length>0,`${provider}: real composer was not mounted`);
    assert(composerCalls.every((call)=>!call.path.includes('cwdPath=entry-a-only')),`${provider}: entry Task cwd leaked to B composer`);
    // Use the real directory selector before the first send so its remember callback runs.
    const cwd=panel().getByRole('combobox',{name:'当前会话工作目录'});
    await cwd.click();
    await page.locator('.ant-select-item-option:visible').filter({hasText:'./owner-b-next'}).click();
    await field().fill(`${provider} 跨入口草稿`);
    await page.waitForFunction(({key,text})=>JSON.parse(localStorage.getItem(key)||'null')?.input===text,{key:draftKey('fixture-task-b',tempId),text:`${provider} 跨入口草稿`});
    const storage=await page.evaluate(({a,b,wrong})=>({a:localStorage.getItem(a),b:localStorage.getItem(b),wrong:localStorage.getItem(wrong)}),{a:cwdKey('fixture-task'),b:cwdKey('fixture-task-b'),wrong:draftKey('fixture-task',tempId)});
    assert(storage.a==='entry-a-only',`${provider}: selecting B cwd overwrote A memory`);
    assert(storage.b==='owner-b-next',`${provider}: B cwd was not remembered under B`);
    assert(storage.wrong===null,`${provider}: temporary draft was written under entry Task A`);
    await chooseMain('工作区看板');
    await chooseMain(`B 入口打开 B ${provider}`,mainId);
    await field().waitFor();
    await page.waitForFunction(({id,text})=>document.querySelector(`[data-temporary-chat-main="${id}"] textarea`)?.value===text,{id:mainId,text:`${provider} 跨入口草稿`});
    assert((await calls()).slots[mainId].current.chat_id===tempId,`${provider}: changing entry replaced B temporary history`);
    await page.screenshot({path:`/tmp/weacon-temporary-chat-artifacts/cross-task-${provider.toLowerCase()}-draft.png`});
    await page.getByRole('button',{name:/新建对话/}).click();await field().waitFor();
    await page.waitForFunction((key)=>localStorage.getItem(key)===null,draftKey('fixture-task-b',tempId));
    assert(await field().inputValue()==='',`${provider}: reset failed to clear owner Task draft`);
    assert(await page.evaluate((key)=>localStorage.getItem(key),cwdKey('fixture-task'))==='entry-a-only',`${provider}: resetting B modified A cwd`);
    await send(`${provider} 在 B 目录发送`);
    const lastSend=(await calls()).calls.filter((call)=>call.path==='/api/tasks/chat/send').at(-1);
    assert(lastSend.body.cwdPath==='owner-b-next',`${provider}: B temporary send used wrong cwd`);
    report.push(`${provider}: cross-Task aggregate/physical entry share draft; composer reads B cwd; directory changes and reset stay under B; send uses B cwd`);
  }
  report.push('board makes no temporary request; main A/B inherit providers; both composers render; history and draft switch independently; reset is main-scoped; refresh restores B; mobile empty center and composer fit');
  return report;
}
