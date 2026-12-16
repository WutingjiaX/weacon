import { verifyPortal } from './portal.browser.mjs'
import { verifyTerminalPanel } from './terminal.browser.mjs'
import assert from 'node:assert/strict'
import { chromium, webkit } from 'playwright'

const engines = { chromium, webkit }
const name = process.env.BROWSER ?? 'webkit'
const browser = await engines[name].launch({ executablePath: process.env.BROWSER_PATH || undefined })
try {
  for (const colorScheme of ['light', 'dark']) {
    const page = await browser.newPage({ colorScheme, viewport: { width: 1060, height: 676 } })
    const problems = []
    page.on('pageerror', e => problems.push(String(e)))
    page.on('console', m => { if (m.type() === 'error') problems.push(m.text().slice(0, 100)) })
    page.on('request', req => { if (/^https?:/.test(req.url())) problems.push(req.url()) })
    let returning = false
    await page.exposeFunction('hasConnection', () => returning)
    await page.addInitScript(() => {
      window.ops = []
      window.webkit = { messageHandlers: { weaconShell: {
        async postMessage({ op }) {
          window.ops.push(op)
          if (op === 'boot' && await window.hasConnection()) return { state: 'ready' }
          if (op === 'retry') return new Promise(resolve => { window.finish = resolve })
          return { state: ({ boot: 'login', login: 'waiting', cancel: 'login' })[op] }
        },
      } } }
    })
    const url = new URL('../dist/index.html', import.meta.url).href
    await page.goto(url)
    const button = text => page.getByRole('button', { name: text })
    const notify = state => page.evaluate(state => window.dispatchEvent(
      new CustomEvent('weacon-shell', { detail: { state } })), state)
    await button('在浏览器中登录').waitFor({ timeout: 6000 })
    const size = await button('在浏览器中登录').boundingBox()
    assert.ok(size.height >= 42 && size.width > 250, 'missing styles in packaged H5')
    await page.locator('.wordmark img').evaluate(image => image.decode())
    assert.ok(await page.locator('.wordmark img').evaluate(image => image.naturalWidth > 0))
    if (process.env.PREVIEW) await page.screenshot({ path: process.env.PREVIEW + '/' + colorScheme + '.png' })
    await page.keyboard.press('Tab')
    // macOS WebKit skips buttons with Tab when full keyboard access is off.
    if (name === 'webkit' && process.platform === 'darwin' &&
        await page.evaluate(() => document.activeElement === document.body)) {
      await page.keyboard.press('Alt+Tab')
    }
    assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BUTTON')
    await page.keyboard.press('Enter')
    await button('取消登录').click()
    await button('在浏览器中登录').click()
    await button('取消登录').waitFor()
    await notify('connecting')
    await page.getByRole('progressbar').waitFor()
    assert.equal(await page.getByRole('button').count(), 0)
    await notify('error')
    await button('重新检查').evaluate(el => { el.click(); el.click() })
    await page.setViewportSize({ width: 560, height: 450 })
    await page.waitForFunction(() => typeof window.finish === 'function')
    await notify('connecting')
    // An earlier reply must not replace newer native progress.
    await page.evaluate(() => window.finish({ state: 'error' }))
    await page.getByText('正在连接这台 Mac', {exact:true}).waitFor()
    await notify('ready')
    await page.getByText('正在打开工作区').waitFor()
    assert.deepEqual(await page.evaluate(() => window.ops), ['boot', 'login', 'cancel', 'login', 'retry'])
    returning = true
    await page.reload()
    await page.getByText('正在打开工作区').waitFor({ timeout: 4000 })
    assert.equal(await page.getByRole('button').count(), 0)
    await notify('login')
    await button('在浏览器中登录').waitFor()
    assert.deepEqual(await page.evaluate(() => window.ops), ['boot'])
    await button('在浏览器中登录').click()
    await button('取消登录').waitFor()
    assert.deepEqual(await page.evaluate(() => window.ops), ['boot', 'login'])
    assert.deepEqual(problems, [])
    await page.close()
    console.log(name, colorScheme, 'login/cancel/callback/connect/retry/reopen/expiry OK')
  }
  await verifyTerminalPanel(browser)
  await verifyPortal(browser)
} finally {
  await browser.close()
}
