// Exercise the production Task panel, including the zoom/overlay geometry and
// request -> registered Chat transition. Stub only the native WK message port.
import { reactBrowser } from '../../tests/react-browser.mjs';
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import ts from 'typescript'

const platform = createRequire(new URL('../../platform/package.json', import.meta.url))
const compile = fileName => ts.transpileModule(
  readFileSync(new URL('../../platform/' + fileName, import.meta.url), 'utf8'),
  { fileName, compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
).outputText

export async function verifyTerminalPanel(browser) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setContent('<div id="task" style="height:660px;margin-left:240px"></div>')
  const antd = platform.resolve('antd/dist/antd.min.js')
  for (const path of [
    reactBrowser,
    createRequire(antd).resolve('dayjs'), antd,
  ]) await page.addScriptTag({ path })

  await page.evaluate(({ tokenSource, panelSource }) => {
    const modules = { react: window.React, antd: window.antd }
    const load = source => {
      const exports = {}
      new Function('require', 'exports', source)(name => modules[name], exports)
      return exports
    }
    modules['@/theme/tokens'] = load(tokenSource)
    const { DesktopTerminalPanel, useDesktopBridge } = load(panelSource)
    const taskId = 'abc'
    const requestId = 'f930c821-25e0-46ac-98a5-77a08def1bcc'
    window.calls = []
    let sessions = []
    window.webkit = { messageHandlers: { weaconDesktop: { postMessage: async body => {
      window.calls.push(body)
      if (body.op === 'probe') return { agentId: 'mac', sessions }
      if (body.op === 'start') {
        sessions = [{ taskId, requestId, provider: body.provider, phase: 'waiting', running: true }]
        window.dispatchEvent(new Event('weacon-desktop-changed'))
      }
    } } } }
    window.register = () => {
      sessions = [{ ...sessions[0], phase: 'registered', chatId: '2d6b227b-7926-446b-9224-20f62cb4eaa8' }]
      window.dispatchEvent(new Event('weacon-desktop-changed'))
    }
    function Task() {
      const session = useDesktopBridge()?.sessions[0]
      return React.createElement(DesktopTerminalPanel, {
        taskId, requestId, provider: 'codex', repos: ['weacon'], taskName: 'Fixture',
        session, chatId: session?.chatId, onClose: () => window.root.unmount(),
      })
    }
    window.root = ReactDOM.createRoot(document.querySelector('#task'))
    window.root.render(React.createElement(Task))
  }, { tokenSource: compile('theme/tokens.ts'), panelSource: compile('app/components/DesktopTerminalPanel.tsx') })

  await page.getByText('打开终端').click()
  await page.getByText(/等待首问/).waitFor()
  await page.evaluate(() => window.register())
  await page.getByText(/已登记/).waitFor()
  await page.waitForFunction(() => window.calls.some(m => m.op === 'layout' && m.rect && m.key.startsWith('2d6b')))
  const start = await page.evaluate(() => window.calls.filter(m => m.op === 'start'))
  assert.deepEqual(start, [{ v: 1, op: 'start', taskId: 'abc', provider: 'codex', repo: 'weacon',
    requestId: 'f930c821-25e0-46ac-98a5-77a08def1bcc' }])
  await page.evaluate(() => {
    const modal = document.createElement('div')
    modal.style.cssText = 'position:fixed;inset:0'
    modal.setAttribute('aria-modal', 'true')
    document.body.appendChild(modal)
  })
  await page.waitForFunction(() => window.calls.filter(m => m.op === 'layout').at(-1)?.rect === null)
  await page.locator('[aria-modal=true]').evaluate(node => node.remove())
  await page.setViewportSize({ width: 940, height: 740 })
  await page.waitForFunction(() => {
    const msg = window.calls.filter(m => m.op === 'layout').at(-1)
    return msg?.width === 940 && msg.rect?.x >= 240 && msg.rect.w > 300
  })
  await page.getByText('关闭终端').click()
  await page.getByText('查看历史').click()
  await page.waitForFunction(() => window.calls.at(-1).op === 'hide')
  assert.equal(await page.evaluate(() => window.calls.find(m => m.op === 'stop')?.key), '2d6b227b-7926-446b-9224-20f62cb4eaa8')
  assert.deepEqual(errors, [])
  await page.close()
  console.log(browser.browserType().name(), 'Task terminal start/registration/overlay/resize/stop/hide OK')
}
