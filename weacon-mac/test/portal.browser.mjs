import assert from 'node:assert/strict'

export async function verifyPortal(browser) {
  const page = await browser.newPage({ colorScheme:'dark', viewport:{ width:1400, height:900 } })
  const errors = []
  page.setDefaultTimeout(7000)
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', e => { if (e.type() === 'error') errors.push(e.text().slice(0,150)) })
  page.on('request', req => { if (/^https?:/.test(req.url())) errors.push(req.url()) })
  await page.addInitScript(() => {
    const tasks = ['Weacon 客户端','工作区导航优化','平台构建与发布','新手引导','数据同步'].map((name,i) =>
      ({id:'task'+i,name,branch:['weacon/7634ebab','main','deploy','feat/onboarding','sync'][i],
        state:i === 3 ? 'creating' : 'ready', repos:i===2 ? ['web','server'] : ['weacon'], pinned:i===0}))
    const chats = [
      {id:crypto.randomUUID(),taskId:'task0',title:'查看对话并续聊',native:true,provider:'codex',state:'idle',updated:new Date(Date.now()-432000000).toISOString()},
      {id:crypto.randomUUID(),taskId:'task0',title:'Agent 工作区接入',native:true,provider:'claude-code',state:'running',updated:new Date(Date.now()-3600000).toISOString()},
      {id:crypto.randomUUID(),taskId:'task0',title:'已有 Web 对话',native:false,provider:'codex',state:'idle',updated:new Date(Date.now()-7200000).toISOString()},
    ]
    let sessions = []
    let pluginState = 'needsTrust'
    window.calls = []
    window.register = () => {
      const s = sessions.at(-1)
      s.phase = 'registered'
      s.chatId = crypto.randomUUID()
      chats.unshift({id:s.chatId,taskId:s.taskId,title:'原生首问已登记',native:true,provider:s.provider,state:'running',updated:new Date().toISOString()})
      window.dispatchEvent(new Event('weacon-desktop-changed'))
    }
    window.webkit = { messageHandlers: {
      weaconShell: { postMessage: async () => ({ state:'ready' }) },
      weaconPortal: { postMessage: async body => {
        window.calls.push(structuredClone(body))
        switch (body.op) {
          case 'tasks': return {items:structuredClone(tasks)}
          case 'folders': return {items:[{id:'folder1',name:'Weacon Lab'}]}
          case 'branches': return {items:[{ id:'local', local:true,name:'feature/cli',branch:'feature/cli',state:'ready',repos:[],count:1 }]}
          case 'chats': return {items:chats.filter(c => c.taskId === body.taskId)}
          case 'repos': return {items:[{name:'weacon',available:true,branch:'deploy'},{name:'unavailable',available:false}]}
          case 'createTask':
            tasks.unshift({id:'added',name:body.name,branch:body.featureId,state:'ready',repos:body.repos.map(r=>r.name)})
            return {id:'added',accepted:true}
          case 'probe': return {agentId:'local',pluginState,sessions:structuredClone(sessions)}
          case 'checkPlugins':
            pluginState = 'ready'
            window.dispatchEvent(new Event('weacon-desktop-changed'))
            return {ok:true}
          case 'start': {
            const s={...body,phase:body.chatId?'registered':'waiting',running:true}
            sessions.push(s)
            return s
          }
          case 'stop': {
            const s=sessions.find(s=>s.requestId===body.key || s.chatId===body.key)
            s.phase='closed';s.running=false
            window.dispatchEvent(new Event('weacon-desktop-changed'))
            return {ok:true}
          }
          default: return {ok:true}
        }
      } },
    } }
  })
  const button = name => page.getByRole('button',{name,exact:true})
  const count = op => page.evaluate(op => window.calls.filter(x => x.op === op).length,op)
  const preview = async name => {
    if (process.env.PREVIEW && browser.browserType().name() === 'webkit') {
      await page.screenshot({path:process.env.PREVIEW + '/' + name + '.png'})
    }
  }
  try {
    await page.goto(new URL('../dist/index.html', import.meta.url).href)
    await page.locator('.p-home .p-chat').first().waitFor()
    assert.equal(await count('start'),0)
    assert.equal(await count('branches'),0)
    await page.getByText(/暂时无法确认 Codex/).waitFor()
    await button('Codex 验证未通过 · 重试').click()
    await button('插件已就绪').waitFor()
    assert.equal(await count('checkPlugins'),1)
    await page.locator('.p-folder').first().click()
    await page.getByTitle('feature/cli',{exact:true}).first().waitFor()
    await page.locator('.p-tree').evaluate(el => { el.scrollTop = 0 })
    await page.mouse.move(1120, 355)
    await preview('portal')
    await page.locator('.p-home .p-choices button').first().click()
    await page.getByText('等待 Plugin 登记').waitFor()
    assert.equal(await count('start'),1)
    const sent = await page.evaluate(() => window.calls.find(c=>c.op==='start'))
    assert.equal(sent.taskId,'task0')
    assert.equal(sent.provider,'codex')
    assert.equal(sent.repo,'weacon')
    assert.equal(sent.chatId,undefined)
    await page.evaluate(() => window.register())
    await page.getByRole('tab',{name:'原生首问已登记'}).waitFor()
    await page.getByText('已关联 Weacon').waitFor()
    await button('新建终端标签').click()
    await page.getByRole('dialog').waitFor()
    await page.waitForFunction(() => window.calls.filter(c=>['layout','hide'].includes(c.op)).at(-1)?.op==='hide')
    await preview('new-chat')
    await button('Claude Code').click()
    await page.waitForFunction(() => window.calls.filter(c=>c.op==='start').length===2)
    await page.getByRole('tab',{name:'原生首问已登记'}).click()
    await button('任务详情').click()
    await page.waitForFunction(() => window.calls.filter(c=>c.op==='layout').at(-1)?.rect.w<900)
    assert.equal(await count('start'),2)
    await button('结束终端').click()
    await button('结束终端').last().click()
    assert.equal(await count('stop'),1)
    await button('收起详情').click()
    await page.locator('.p-tree .p-chat').filter({hasText:'查看对话并续聊'}).first().click()
    await page.waitForFunction(() => window.calls.filter(c=>c.op==='start').length===3)
    const resumed=await page.evaluate(()=>window.calls.filter(c=>c.op==='start').at(-1))
    assert.ok(resumed.chatId && !resumed.repo)
    await button('新建 Task').click()
    await page.getByPlaceholder('任务名称').fill('Mac 新任务')
    await page.getByPlaceholder('留空使用 Weacon 自动生成的分支').fill('feat/mac')
    await page.getByRole('checkbox',{name:/weacon/}).check()
    assert.ok(await page.getByRole('checkbox',{name:/unavailable/}).isDisabled())
    await preview('create-task')
    await button('创建任务').click()
    await page.getByRole('heading',{name:'Mac 新任务'}).waitFor()
    const creates = await page.evaluate(() => window.calls.filter(c=>c.op==='createTask'))
    assert.deepEqual(creates,[{v:1,op:'createTask', name:'Mac 新任务',description:'',featureId:'feat/mac',repos:[{name:'weacon',branch:'deploy',targetPath:'./weacon'}]}])
    await page.locator('.p-task-name').filter({hasText:'平台构建与发布'}).click()
    await page.locator('.p-home .p-choices button').last().click()
    const choice = page.getByRole('dialog')
    assert.equal(await choice.getByRole('button', {name:'Codex'}).count(),0)
    assert.ok(await choice.getByRole('button', {name:'Claude Code'}).isDisabled())
    await choice.getByLabel('工作仓库').selectOption('server')
    await choice.getByRole('button',{name:'Claude Code'}).click()
    await page.waitForFunction(() => window.calls.filter(c=>c.op==='start').length===4)
    const multi=await page.evaluate(()=>window.calls.filter(c=>c.op==='start').at(-1))
    assert.equal(multi.provider,'claude-code')
    assert.equal(multi.repo,'server')
    await button('自动化').click()
    await button('返回工作区').click()
    await page.getByRole('textbox',{name:'搜索工作区和对话'}).fill('Mac 新任务')
    assert.equal(await page.locator('.p-task-name').count(),1)
    await button('清空搜索').click()
    await page.locator('.p-tree .p-chat').filter({hasText:'已有 Web 对话'}).first().click()
    await button('返回工作区').waitFor()
    assert.equal(await count('start'),4)
    assert.deepEqual(errors,[])
    console.log(browser.browserType().name(),'Portal local tree, create, PTY, registration, resume and Web navigation OK')
  } catch (e) {
    console.error(errors, await page.evaluate(() => window.calls?.slice(-10)))
    if (process.env.PREVIEW) await page.screenshot({path:process.env.PREVIEW+'/portal-failure.png'})
    throw e
  } finally { await page.close() }
}
