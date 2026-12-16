// Run: node bin/team-space-switcher.browser.mjs
import { reactBrowser } from '../../tests/react-browser.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const compile = (file) => ts.transpileModule(read(file), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.React,
    esModuleInterop: true,
  },
}).outputText;

function mount(sources) {
  const React = window.React;
  const antd = window.antd;
  const { createElement: element, createContext: context } = React;
  const modules = {
    react: React,
    antd,
    '@ant-design/icons': window.icons,
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light', preference: 'light', toggle() {} }) },
    'next/navigation': {
      usePathname: () => '/devbox',
      useRouter: () => ({ replace() {}, push(path) { window.lastNavigationPath = path; } }),
    },
    '../lib/basePath': { withBase: (url) => url },
    '../lib/analytics': { startAnalyticsEngagement() {}, trackClientEvent() {}, setAnalyticsSurfaceOpen() {}, trackSurfaceOpened() {} },
    '../lib/NotificationContext': {
      NotificationProvider: ({ children }) => children,
      ChatReadVisibilityProvider: ({ children }) => children,
    },
    '../lib/useIsMobile': { useIsMobile: () => false },
    '../lib/rightPanelPreferences': { OPEN_RIGHT_PANEL_EVENT: 'weacon:open-right-panel' },
    './BrandLogo': { BrandLogo: () => element('span', null, '◈') },
    './MobileNavigation': { MobileNavigation: () => null },
    './GlobalSearch': { GlobalSearch: () => null },
    './NotificationBell': { NotificationBell: () => null },
    './ResizeHandle': { ResizeHandle: () => null },
    './ShellContext': { ShellContext: context(null) },
    '../lib/teamApi': { teamApi: { list: async () => {
      const response = await fetch('/api/teams');
      if (!response.ok) throw new Error('团队暂不可用');
      return response.json();
    } } },
  };
  const load = (name) => {
    const exports = {};
    new Function('exports', 'require', sources[name])(exports, (dependency) => {
      if (!(dependency in modules)) throw new Error('Unknown fixture dependency ' + dependency);
      return modules[dependency];
    });
    return exports;
  };
  const tokens = modules['@/theme/tokens'] = load('tokens');
  const teamContext = modules['./TeamSpaceContext'] = load('context');
  modules['../nav'] = load('nav');
  modules['../components/TeamSpaceSwitcher'] = load('switcher');
  modules['../components/AppShell'] = load('appShell');
  document.head.appendChild(Object.assign(document.createElement('style'), { textContent: tokens.buildCssVariables() }));
  const Shell = load('shell').default;
  function Workspace() {
    window.refreshTeams = teamContext.useTeamSpace().refreshTeams;
    return null;
  }
  window.ReactDOM.createRoot(document.getElementById('root')).render(
    element(antd.ConfigProvider, { theme: tokens.lightTheme }, element(antd.App, null, element(Shell, null, element(Workspace)))),
  );
}

async function check(page, fixture, mount) {
  page.setDefaultTimeout(5000);
  const fail = (condition, message) => { if (!condition) throw new Error(message); };
  const delayResponse = () => {
    let onRequest;
    let release;
    const requested = new Promise((resolve) => { onRequest = resolve; });
    const response = new Promise((resolve) => { release = resolve; });
    return { requested, release, fulfill: async (route) => {
      onRequest();
      await route.fulfill({ json: await response });
    } };
  };
  let auth = delayResponse();
  let settings = delayResponse();
  let teams = delayResponse();
  await page.route('http://team-space.test/**', async (route) => {
    const pathname = route.request().url().slice('http://team-space.test'.length).split('?')[0];
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
    if (pathname === '/api/auth/me') return auth.fulfill(route);
    if (pathname === '/api/user/settings' && route.request().method() === 'GET') return settings.fulfill(route);
    if (pathname === '/api/user/settings' && route.request().method() === 'POST') return route.fulfill({ json: { ok: true } });
    if (pathname === '/api/teams') return teams.fulfill(route);
    return route.abort();
  });

  const loadPage = async () => {
    await page.goto('http://team-space.test');
    for (const file of fixture.scripts) await page.addScriptTag({ path: file });
    await page.addStyleTag({ content: 'body{margin:0}\n' + fixture.styles });
    await page.addScriptTag({ content: '(' + mount + ')(' + JSON.stringify(fixture.sources) + ')' });
  };
  await page.setViewportSize({ width: 800, height: 600 });
  await loadPage();
  const expandNavigation = page.getByRole('button', { name: '展开导航' });
  const collapseNavigation = page.getByRole('button', { name: '收起导航' });
  const teamNav = page.locator('.weacon-nav [aria-haspopup="true"]').filter({ hasText: '团队空间' });
  const teamConfigPopupItem = page.locator('.ant-menu-submenu-popup').getByRole('menuitem', { name: /团队配置/ });
  const teamConfigInlineItem = page.locator('.weacon-nav').getByRole('menuitem', { name: /团队配置/ });
  const waitForExpandedNavigation = async () => {
    await collapseNavigation.waitFor();
    await page.waitForFunction(() => {
      const sider = document.querySelector('.ant-layout-sider');
      return sider instanceof HTMLElement && sider.getBoundingClientRect().width === parseFloat(sider.style.width);
    });
  };
  await expandNavigation.click();
  await waitForExpandedNavigation();
  const trigger = page.locator('.ant-layout-sider').getByRole('button', { name: /切换空间|正在恢复空间/ });
  const menu = page.locator('.ant-dropdown').getByRole('menu');
  await auth.requested;
  const acceptAuth = () => auth.release({ ok: true, user: { id: 'fixture', name: '用户' } });
  await trigger.waitFor();
  const label = () => trigger.innerText();
  const geometry = () => trigger.evaluate((button) => {
    const bounds = button.getBoundingClientRect();
    const glyph = button.querySelector('svg');
    return {
      trigger: [bounds.x, bounds.y, bounds.width, bounds.height],
      iconX: glyph?.getBoundingClientRect().x,
      lines: Array.from(button.querySelectorAll('.ant-typography'), (line) => {
        const { x, y } = line.getBoundingClientRect();
        return [x, y];
      }),
    };
  });
  const initial = { label: await label(), geometry: await geometry(), disabled: await trigger.isDisabled() };
  acceptAuth();
  await settings.requested;
  const beforeSettings = { label: await label(), geometry: await geometry() };
  settings.release({ settings: { selectedTeamId: 5 } });
  await teams.requested;
  const restoring = { label: await label(), geometry: await geometry() };
  const availableTeams = [{ id: 5, name: '研发团队' }, { id: 9, name: '平台团队' }];
  teams.release(availableTeams);
  await trigger.getByText('研发团队').waitFor();
  const restored = { label: await label(), geometry: await geometry() };
  fail(await teamNav.getAttribute('aria-expanded') === 'true', 'Expanded navigation should show the team links by default');
  for (const snapshot of [initial, beforeSettings, restoring]) {
    fail(!snapshot.label.includes('个人空间'), 'Personal space flashed during team restore');
    fail(JSON.stringify(snapshot.geometry) === JSON.stringify(restored.geometry), 'The icon or text lines shifted: ' + JSON.stringify({ snapshot, restored }));
  }
  fail(initial.disabled, 'The workspace menu opened before the scope was restored');

  const measure = async () => {
    await page.evaluate(() => {
      window.popupFrames = new Promise((resolve) => {
        const frames = [];
        const start = performance.now();
        let shownAt;
        function sample(now) {
          const popup = document.querySelector('.ant-dropdown:not(.ant-dropdown-hidden)');
          if (popup) {
            const style = getComputedStyle(popup);
            if (Number(style.opacity) > 0.05 && style.visibility !== 'hidden' && style.display !== 'none') {
              shownAt ??= now;
              const { x, y, width, height } = popup.getBoundingClientRect();
              frames.push([x, y, width, height]);
            }
          }
          if ((shownAt !== undefined && now - shownAt >= 350) || now - start > 1000) resolve(frames);
          else requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      });
    });
    await trigger.click();
    const frames = await page.evaluate(() => window.popupFrames);
    fail(frames.length > 2, 'Expected several visible dropdown frames');
    const settled = frames.at(-1);
    return { settled, deviation: Math.max(...frames.flatMap((frame) => frame.map((value, index) => Math.abs(value - settled[index])))) };
  };
  const firstOpen = await measure();
  await page.mouse.click(700, 400);
  await menu.waitFor({ state: 'hidden' });
  const secondOpen = await measure();
  for (const { settled, deviation } of [firstOpen, secondOpen]) {
    const [triggerLeft, , triggerWidth] = restored.geometry.trigger;
    fail(deviation <= 1, 'Dropdown visibly changed size or position: ' + deviation);
    fail(Math.abs(triggerLeft - settled[0]) <= 1 && Math.abs(triggerWidth - settled[2]) <= 1,
      'Dropdown and trigger are misaligned: ' + JSON.stringify({ settled, trigger: restored.geometry.trigger }));
  }
  await page.getByRole('menuitem', { name: '平台团队' }).click();
  await trigger.getByText('平台团队').waitFor();

  await trigger.focus();
  await page.keyboard.press('Enter');
  await menu.waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });

  teams = delayResponse();
  await page.evaluate(() => { void window.refreshTeams(); });
  await teams.requested;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  fail((await label()).includes('平台团队'), 'The active workspace text changed during background refresh');
  fail(!await trigger.isDisabled(), 'The workspace menu was disabled during background refresh');
  fail(JSON.stringify(await geometry()) === JSON.stringify(restored.geometry), 'The trigger shifted during background refresh');
  teams.release(availableTeams);

  auth = delayResponse();
  settings = delayResponse();
  teams = delayResponse();
  await loadPage();
  await waitForExpandedNavigation();
  await trigger.getByText('正在恢复…').waitFor();
  acceptAuth();
  await settings.requested;
  settings.release({ settings: { selectedTeamId: null } });
  await teams.requested;
  teams.release(availableTeams);
  await trigger.getByText('个人空间').waitFor();
  fail(JSON.stringify(await geometry()) === JSON.stringify(restored.geometry), 'The personal workspace text shifted the trigger');

  await collapseNavigation.click();
  await page.mouse.move(700, 400);
  auth = delayResponse();
  settings = delayResponse();
  teams = delayResponse();
  await loadPage();
  await expandNavigation.waitFor();
  await auth.requested;
  acceptAuth();
  await settings.requested;
  settings.release({ settings: { selectedTeamId: 5 } });
  await teams.requested;
  teams.release(availableTeams);
  await teamNav.waitFor();
  fail(await teamNav.getAttribute('aria-expanded') === 'false', 'The team submenu opened during a collapsed navigation refresh');
  fail(!await teamConfigPopupItem.isVisible(), 'The team submenu popup is visible before interacting with the navigation');

  await teamNav.hover();
  await teamConfigPopupItem.waitFor();
  await page.mouse.move(700, 400);
  await teamConfigPopupItem.waitFor({ state: 'hidden' });
  await teamNav.press('Enter');
  await teamConfigPopupItem.waitFor();
  await page.waitForFunction(() => document.activeElement?.matches('.ant-menu-submenu-popup [role="menuitem"]'));
  await teamConfigPopupItem.press('Enter');
  await page.waitForFunction(() => window.lastNavigationPath === '/team-config');

  await expandNavigation.click();
  await waitForExpandedNavigation();
  await teamConfigInlineItem.waitFor();
  await teamNav.click();
  await teamConfigInlineItem.waitFor({ state: 'hidden' });
  await collapseNavigation.click();
  await expandNavigation.click();
  await waitForExpandedNavigation();
  fail(await teamNav.getAttribute('aria-expanded') === 'false', 'Toggling the sidebar reopened a manually closed team group');

  return { passed: true, initial, beforeSettings, restoring, restored, firstOpen, secondOpen };
}

const fixture = {
  scripts: [
    reactBrowser,
    require.resolve('dayjs/dayjs.min.js'),
    require.resolve('antd/dist/antd.min.js'),
    require.resolve('@ant-design/icons/package.json').replace('/package.json', '/dist/index.umd.min.js'),
  ],
  sources: {
    appShell: compile('app/components/AppShell.tsx'),
    context: compile('app/(shell)/TeamSpaceContext.tsx'),
    nav: compile('app/nav.tsx'),
    shell: compile('app/(shell)/layout.tsx'),
    switcher: compile('app/components/TeamSpaceSwitcher.tsx'),
    tokens: compile('theme/tokens.ts'),
  },
  styles: read('theme/global.css'),
};
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-team-switcher-'));
const cli = (args) => execFileSync('playwright-cli', ['-s=team-switcher-' + process.pid, ...args], { cwd: temp, encoding: 'utf8', timeout: 30000 });
try {
  const browserCache = path.join(os.homedir(), '.cache', 'ms-playwright');
  const executablePath = fs.existsSync(browserCache) ? fs.readdirSync(browserCache)
    .filter((entry) => /^chromium-\d+$/.test(entry)).sort().reverse()
    .flatMap((entry) => ['chrome-linux64/chrome', 'chrome-linux/chrome'].map((executable) => path.join(browserCache, entry, executable)))
    .find(fs.existsSync) : undefined;
  const configFile = path.join(temp, 'config.json');
  const scriptFile = path.join(temp, 'check.js');
  fs.writeFileSync(configFile, JSON.stringify({ browser: { browserName: 'chromium', launchOptions: { headless: true, executablePath } } }));
  fs.writeFileSync(scriptFile, 'async page => (' + check + ')(page,' + JSON.stringify(fixture) + ',' + mount + ')');
  cli(['open', 'about:blank', '--config=' + configFile]);
  const result = cli(['run-code', '--filename=' + scriptFile]).split('### Ran Playwright code')[0];
  assert.match(result, /"passed":true/);
  console.log(result.trim());
} catch (error) {
  process.stderr.write(error.stdout || error.stderr || error.message);
  process.exitCode = 1;
} finally {
  try { cli(['close']); } catch { /* Keep the browser assertion failure. */ }
  fs.rmSync(temp, { recursive: true, force: true });
}
