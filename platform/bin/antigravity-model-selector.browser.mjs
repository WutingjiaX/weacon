// Run from platform/: node bin/antigravity-model-selector.browser.mjs
// Requires playwright-cli and Chromium. PLAYWRIGHT_EXECUTABLE_PATH can select an existing Chromium.
import { reactBrowser } from '../../tests/react-browser.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const vendorScripts = [
  reactBrowser,
  require.resolve('dayjs/dayjs.min.js'),
  require.resolve('antd/dist/antd.min.js'),
  require.resolve('@ant-design/icons/package.json').replace('/package.json', '/dist/index.umd.min.js'),
];
const sources = Object.fromEntries(Object.entries({
  '@/theme/tokens': '../theme/tokens.ts',
  './BusinessTag': '../app/components/BusinessTag.tsx',
  './ChatComposerSelectorButton': '../app/components/ChatComposerSelectorButton.tsx',
  selector: '../app/components/AntigravityModelSelector.tsx',
}).map(([name, file]) => [name, ts.transpileModule(fs.readFileSync(new URL(file, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText]));
const styles = fs.readFileSync(new URL('../theme/global.css', import.meta.url), 'utf8');

function mountFixture({ mode, sources }) {
  const { React, ReactDOM, antd, icons } = window;
  const { createElement, useState } = React;
  const modules = {
    react: React,
    antd,
    '@ant-design/icons': icons,
    '@/theme/ThemeProvider': { useTheme: () => ({ mode }) },
    '../lib/basePath': { withBase: url => '/weacon' + url },
  };
  for (const [name, source] of Object.entries(sources)) {
    const exports = {};
    new Function('React', 'require', 'exports', source)(React, dependency => {
      if (!(dependency in modules)) throw new Error(`Missing fixture dependency ${dependency}`);
      return modules[dependency];
    }, exports);
    modules[name] = exports;
  }
  const { getTheme, buildCssVariables } = modules['@/theme/tokens'];
  const themeStyle = document.createElement('style');
  themeStyle.textContent = buildCssVariables();
  document.head.append(themeStyle);
  document.documentElement.dataset.theme = mode;
  document.documentElement.style.colorScheme = mode;
  const { AntigravityModelSelector } = modules.selector;

  const withEfforts = (id, displayName, efforts = ['low', 'medium', 'high', 'xhigh']) => ({
    id, displayName, supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })),
  });
  const catalog = [
    withEfforts('gemini-neon', 'Gemini 4 Neon'),
    ...Array.from({ length: 14 }, (_, index) => withEfforts(`native-${index}`, `Native model ${index + 1}`)),
    withEfforts('orchestrator', 'Orchestrator'),
    withEfforts('opus', 'Claude Opus 5.5'),
    withEfforts('sonnet', 'Claude Sonnet 5.5'),
    { id: 'model-only', displayName: 'Model without effort' },
  ];
  const fixture = window.fixture = { requests: [] };
  window.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    fixture.requests.push({ url, method: init.method, body });
    return { ok: true, json: async () => ({ ok: true, settings: body.args }) };
  };

  function Parent() {
    const [chatId, setChatId] = useState('chat-a');
    const [models, setModels] = useState(catalog);
    const [settings, setSettings] = useState({ model: 'gemini-neon', effort: 'high' });
    const [revision, setRevision] = useState(0);
    const [, setSaving] = useState(false);
    fixture.rerender = () => setRevision(current => current + 1);
    fixture.switchChat = () => {
      setChatId('chat-b');
      setSettings({ model: 'sonnet', effort: 'low' });
    };
    fixture.replaceCatalog = () => setModels([withEfforts('sonnet', 'Claude Sonnet 5.5 (updated)', ['high', 'xhigh'])]);
    fixture.updateSettings = settings => setSettings(settings);
    return createElement(React.Fragment, null,
      createElement('output', { id: 'revision' }, revision),
      createElement(AntigravityModelSelector, {
        key: `${chatId}:.`, chatId, models, settings: { ...settings }, defaultEffort: 'high',
        request: { sequence: 0 }, onSaved: setSettings, onSavingChange: setSaving,
        disabled: false, running: false,
      }));
  }

  ReactDOM.createRoot(document.getElementById('root')).render(
    createElement(antd.ConfigProvider, { theme: getTheme(mode) }, createElement(antd.App, null, createElement(Parent))),
  );
}

async function check(page, { vendorScripts, sources, styles, mount }) {
  const outcomes = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  await page.setViewportSize({ width: 900, height: 650 });
  for (const mode of ['light', 'dark']) {
    await page.goto('about:blank');
    await page.setContent('<main id="root" style="position:fixed;right:60px;bottom:90px"></main>');
    for (const file of vendorScripts) await page.addScriptTag({ path: file });
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: `(${mount})(${JSON.stringify({ mode, sources })})` });

    const trigger = page.getByRole('button', { name: 'Antigravity 模型与推理强度' });
    const menus = page.locator('.ant-cascader-dropdown:visible .ant-cascader-menu');
    const models = menus.nth(0);
    const efforts = menus.nth(1);
    const item = (menu, text) => menu.getByText(text, { exact: true });
    const active = menu => menu.locator('.ant-cascader-menu-item-active');
    const expectActive = (menu, text) => item(active(menu), text).waitFor();
    const snapshot = async () => ({
      open: await trigger.getAttribute('aria-expanded'),
      scrollTop: await models.evaluate(node => node.scrollTop),
      model: await active(models).textContent(),
      efforts: await efforts.getByRole('menuitemcheckbox').allTextContents(),
      activeEffort: await active(efforts).allTextContents(),
    });

    await trigger.click();
    await expectActive(models, 'Gemini 4 Neon');
    await expectActive(efforts, 'high');
    await item(models, 'Native model 2').click();
    await expectActive(models, 'Native model 2');
    await models.hover();
    await page.mouse.wheel(0, 1500);
    await page.waitForFunction(() => {
      const list = document.querySelector('.ant-cascader-menu');
      return list.scrollTop > 0 && list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
    });

    const before = await snapshot();
    for (let revision = 1; revision <= 3; revision += 1) {
      await page.evaluate(() => window.fixture.rerender());
      await page.waitForFunction(revision => document.querySelector('#revision').textContent === String(revision), revision);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const after = await snapshot();
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        throw new Error(`${mode} parent render ${revision} reset the open menu: ${JSON.stringify({ before, after })}`);
      }
    }
    const thumb = await models.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const rightBorder = parseFloat(style.borderRightWidth);
      const width = node.offsetWidth - node.clientWidth - node.clientLeft - rightBorder;
      return { width, x: rect.right - rightBorder - width / 2, y: rect.bottom - 14, targetY: rect.top + 10 };
    });
    if (thumb.width <= 0) throw new Error('The model list has no draggable scrollbar');
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    if (await models.evaluate(node => node.scrollTop) !== before.scrollTop) throw new Error('Mouse down missed the scrollbar thumb');
    await page.mouse.move(thumb.x, thumb.targetY, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('.ant-cascader-menu').scrollTop <= 5);
    const dragged = await snapshot();
    if (dragged.model !== before.model || dragged.open !== 'true') throw new Error('Dragging changed the active model or closed the menu');

    await item(models, 'Claude Opus 5.5').click();
    await item(efforts, 'medium').click();
    await item(trigger, 'Claude Opus 5.5 · medium').waitFor();
    await models.waitFor({ state: 'hidden' });
    await trigger.click();
    await expectActive(models, 'Claude Opus 5.5');
    await expectActive(efforts, 'medium');
    await item(models, 'Model without effort').click();
    await item(trigger, 'Model without effort').waitFor();
    await models.waitFor({ state: 'hidden' });
    await trigger.click();
    await expectActive(models, 'Model without effort');
    await efforts.waitFor({ state: 'hidden' });

    const requests = await page.evaluate(() => window.fixture.requests);
    const expectedRequests = [['opus', 'medium'], ['model-only', '']].map(([model, effort]) => ({
      url: '/weacon/api/tasks/chat/chat-a/command', method: 'POST', body: { command: 'model', args: { model, effort } },
    }));
    if (JSON.stringify(requests) !== JSON.stringify(expectedRequests)) throw new Error(`Unexpected save requests: ${JSON.stringify(requests)}`);

    await page.evaluate(() => window.fixture.switchChat());
    await item(trigger, 'Claude Sonnet 5.5 · low').waitFor();
    await models.waitFor({ state: 'hidden' });
    await trigger.click();
    await expectActive(models, 'Claude Sonnet 5.5');
    await expectActive(efforts, 'low');
    await page.evaluate(() => window.fixture.updateSettings({ model: 'sonnet', effort: 'xhigh' }));
    await item(trigger, 'Claude Sonnet 5.5 · xhigh').waitFor();
    await expectActive(efforts, 'xhigh');
    await page.evaluate(() => window.fixture.replaceCatalog());
    await item(trigger, 'Claude Sonnet 5.5 (updated) · xhigh').waitFor();
    await expectActive(models, 'Claude Sonnet 5.5 (updated)');
    await expectActive(efforts, 'xhigh');
    const updated = await snapshot();
    if (updated.efforts.join() !== 'high,xhigh' || await models.getByRole('menuitemcheckbox').count() !== 1) {
      throw new Error(`Catalog refresh left stale options: ${JSON.stringify(updated)}`);
    }
    outcomes.push({ mode, preservedScrollTop: before.scrollTop, activeModel: before.model, draggedScrollTop: dragged.scrollTop, saves: requests.length });
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return { outcomes };
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-antigravity-selector-'));
const session = `antigravity-selector-${process.pid}`;
const cli = args => execFileSync('playwright-cli', [`-s=${session}`, ...args], { encoding: 'utf8', timeout: 60_000, cwd: temp });
try {
  const configFile = path.join(temp, 'browser.json');
  const launchOptions = { headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] };
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) launchOptions.executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  fs.writeFileSync(configFile, JSON.stringify({ browser: { browserName: 'chromium', launchOptions } }));
  const script = path.join(temp, 'check.js');
  fs.writeFileSync(script, `async page => (${check})(page, ${JSON.stringify({ vendorScripts, sources, styles, mount: mountFixture.toString() })})`);
  cli(['open', 'about:blank', `--config=${configFile}`]);
  const result = cli(['run-code', `--filename=${script}`]).split('### Ran Playwright code')[0].trim();
  assert.match(result, /"outcomes"/, result);
  console.log(result);
} finally {
  try { cli(['close']); } catch { /* preserve the original failure */ }
  fs.rmSync(temp, { recursive: true, force: true });
}
