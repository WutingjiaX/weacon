// Run with a separate install of esbuild/playwright:
//   node platform/bin/page-realtime.browser.mjs /path/to/install-prefix
// Optional: CHROME_PATH points at a local Chrome binary instead of Playwright Chromium.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { PAGE_REALTIME_IDLE_MS } from '../app/lib/pageRealtimeIdle.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.resolve(process.argv[2] ?? '.', 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

const { outputFiles } = await build({
  stdin: { sourcefile: 'fixture.tsx', resolveDir: root, loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import './app/chat-mobile.css';
    import { ThemeProvider } from './theme/ThemeProvider';
    import { PageRealtimeProvider, usePageRealtime } from './app/lib/PageRealtimeContext';
    import { usePageEventSource } from './app/lib/usePageEventSource';
    import { ShellTerminal } from './app/components/TaskShell';
    import { NotificationProvider } from './app/lib/NotificationContext';
    import { TeamSpaceContext } from './app/(shell)/TeamSpaceContext';
    import AppServerChatPanel from './app/tasks-app-server-chat-panel';
    import ClaudeChatPanel from './app/tasks-claude-chat-panel';
    const qs = new URLSearchParams(location.search);
    const tab = qs.get('tab');
    const chat = { chatId: tab, taskId: 'fixture-task', sessionId: 'fixture-session', taskName: '任务', devboxName: '开发机', repos: [] };
    localStorage.setItem('weacon-theme', qs.get('theme') || 'light');
    function FixtureMode() {
      return <output data-testid="page-realtime-mode">{usePageRealtime(false).mode}</output>;
    }
    function Content() {
      const [reconciles, setReconciles] = useState(0);
      const stream = qs.has('noStreams') ? null : '/stream?tab=' + tab;
      usePageEventSource(stream && stream + '&lane=1', () => {}, () => setReconciles(n => n + 1));
      usePageEventSource(stream && stream + '&lane=2', () => {});
      return <>
        <textarea aria-label="草稿" />
        <output aria-label="历史对账">{reconciles}</output>
        {qs.has('shell') && <div style={{ width: 720, height: 300 }}>
          <ShellTerminal taskId={tab} shellId="default" active onTerminate={async () => {}}
            requestUrl={'/ticket?tab=' + tab} pauseWhenIdle={qs.get('shell') === 'persistent'} />
        </div>}
      </>;
    }
    createRoot(document.getElementById('root')).render(
      <ThemeProvider><PageRealtimeProvider>
        <FixtureMode />
        {qs.has('panel') ? (
          <NotificationProvider ownerSsoId={null}>
            <TeamSpaceContext.Provider value={{ user: null, teams: [], scope: { kind: 'personal' } }}>
              <div style={{ height: 'min(580px, 85vh)' }}>
                {qs.has('claude')
                  ? <ClaudeChatPanel {...chat} />
                  : <AppServerChatPanel {...chat} readOnly liveReadOnly fixedWorkingDirectory providerName="TraeX" />}
              </div>
            </TeamSpaceContext.Provider>
          </NotificationProvider>
        ) : <Content />}
      </PageRealtimeProvider></ThemeProvider>,
    );
  ` },
  bundle: true, platform: 'browser', jsx: 'automatic', tsconfig: path.join(root, 'tsconfig.json'),
  outfile: 'fixture.js', write: false, define: { 'process.env.NODE_ENV': '"production"', 'process.env.NEXT_PUBLIC_BASE_PATH': '""' },
});
const assets = new Map(outputFiles.map(file => ['/' + path.basename(file.path), file.contents]));
const sse = new Map();
const streamRequests = new Map();
const historyRequests = new Map();
const collaborationModes = new Map();
const failingStreams = new Set(['unavailable']);
const heldStreams = new Set();
const pendingStreams = new Map();
const sockets = new Map();
const tickets = [];
const ws = new WebSocketServer({ noServer: true, handleProtocols: () => 'weacon-terminal' });
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const tab = url.searchParams.get('tab') ?? url.pathname.split('/').at(-2);
  if (url.pathname.endsWith('/stream')) {
    streamRequests.set(tab, (streamRequests.get(tab) ?? 0) + 1);
    if (failingStreams.has(tab)) {
      res.writeHead(503).end();
      return;
    }
    const connect = () => {
      sse.set(tab, (sse.get(tab) ?? 0) + 1);
      res.on('close', () => sse.set(tab, sse.get(tab) - 1));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': connected\n\n');
    };
    if (heldStreams.has(tab)) pendingStreams.set(tab, connect);
    else connect();
  } else if (url.pathname === '/ticket') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    tickets.push([tab, JSON.parse(Buffer.concat(chunks)).operation]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, endpoint: '/shell?tab=' + tab, gatewayToken: 'fixture' }));
  } else if (url.pathname.startsWith('/api/tasks/chat/')) {
    let body = { ok: false, error: 'fixture route unused' };
    if (url.pathname.endsWith('/history')) {
      historyRequests.set(tab, (historyRequests.get(tab) ?? 0) + 1);
      body = { ok: true, events: [], collaborationMode: collaborationModes.get(tab) ?? 'default', historySource: 'devbox-session' };
    } else if (url.pathname.endsWith('/composer')) {
      body = { ok: true, commands: [], models: [], settings: { collaborationMode: collaborationModes.get(tab) ?? 'default' }, sessionInitialized: true };
    } else if (url.pathname.endsWith('/agent-dispatches')) {
      body = { ok: true, dispatches: [] };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  } else if (assets.has(url.pathname)) {
    res.setHeader('content-type', url.pathname.endsWith('.css') ? 'text/css' : 'application/javascript');
    res.end(assets.get(url.pathname));
  } else {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
  }
});
server.on('upgrade', (req, socket, head) => {
  const tab = new URL(req.url, 'http://localhost').searchParams.get('tab');
  ws.handleUpgrade(req, socket, head, (conn) => {
    sockets.set(tab, (sockets.get(tab) ?? 0) + 1);
    conn.on('close', () => sockets.set(tab, sockets.get(tab) - 1));
  });
});

async function waitFor(check, label) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail(label);
}

server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const context = await browser.newContext();
  context.setDefaultTimeout(10_000);
  await context.clock.install();
  await context.addInitScript(() => {
    // Deterministic visibility and elapsed time in headless Chrome. All SSE
    // requests, HTTP/1.1 connection slots and terminal WebSockets are real.
    window.process = { env: { NODE_ENV: 'production' } };
    let shown = !new URLSearchParams(location.search).has('hidden');
    Object.defineProperty(document, 'visibilityState', { get: () => shown ? 'visible' : 'hidden' });
    window.setFixtureVisibility = (visible) => {
      shown = visible;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  const errors = [];
  const changeVisibility = (page, visible) =>
    page.evaluate(value => window.setFixtureVisibility(value), visible);
  const enterBackground = async (page) => {
    await changeVisibility(page, false);
    await page.getByTestId('page-realtime-mode').filter({ hasText: /^background$/ }).waitFor();
  };
  const open = async (tab, params = '') => {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/?tab=${tab}${params}`, { timeout: 10_000 });
    const loaded = params.includes('&panel') ? page.locator('.virtual-chat-list__scroller') : page.getByRole('textbox', { name: '草稿' });
    await loaded.waitFor().catch(error => {
      throw new Error(`Could not open fixture tab ${tab}: ${errors.join('; ')}`, { cause: error });
    });
    return page;
  };

  const first = await open('first', '&shell=persistent');
  await waitFor(() => sse.get('first') === 2 && sockets.get('first') === 1, 'first tab did not connect');
  await first.getByRole('textbox', { name: '草稿' }).fill('未提交的草稿');
  await enterBackground(first);
  await first.clock.fastForward(PAGE_REALTIME_IDLE_MS - 5_000);
  assert.equal(sse.get('first'), 2, 'SSE disconnected before the idle deadline');
  assert.equal(sockets.get('first'), 1, 'Shell disconnected before the idle deadline');
  await changeVisibility(first, true);
  await first.getByText('1', { exact: true }).waitFor();
  assert.equal(streamRequests.get('first'), 2, 'returning early should keep the open streams');
  assert.equal(await first.getByRole('dialog').count(), 0);

  await enterBackground(first);
  await first.clock.fastForward(PAGE_REALTIME_IDLE_MS - 5_000);
  assert.equal(sse.get('first'), 2, 'a new trip to the background should get a fresh idle interval');
  await first.clock.fastForward(5_100);
  await waitFor(() => sse.get('first') === 0 && sockets.get('first') === 0, 'background connections survived the idle deadline');
  for (let i = 0; i < 8; i++) {
    const name = 'other-' + i;
    const page = await open(name);
    await waitFor(() => sse.get(name) === 2, 'a new tab could not use the freed SSE slots');
    await enterBackground(page);
    await page.clock.fastForward(PAGE_REALTIME_IDLE_MS + 1);
    await waitFor(() => sse.get(name) === 0, 'tab retained streams past the idle deadline');
    await page.close();
  }
  const hidden = await open('hidden', '&hidden');
  assert.equal(streamRequests.has('hidden'), false, 'background hydration unexpectedly opened SSE');
  await hidden.close();

  await changeVisibility(first, true);
  await waitFor(() => sse.get('first') === 2 && sockets.get('first') === 1, 'resume did not reattach');
  await first.getByText('3', { exact: true }).waitFor();
  assert.equal(await first.getByRole('dialog').count(), 0);
  assert.equal(await first.getByRole('textbox', { name: '草稿' }).inputValue(), '未提交的草稿');
  assert.deepEqual(tickets.filter(([tab]) => tab === 'first'), [['first', 'attach'], ['first', 'attach']]);

  const setup = await open('setup', '&shell=temporary&noStreams');
  await waitFor(() => sockets.get('setup') === 1, 'temporary setup shell did not connect');
  await changeVisibility(setup, false);
  await context.clock.fastForward(PAGE_REALTIME_IDLE_MS + 1);
  await changeVisibility(setup, true);
  assert.equal(sockets.get('setup'), 1, 'temporary setup shell must not be detached');
  await setup.close();
  await first.close();

  const panel = await open('panel', '&panel&theme=dark');
  await waitFor(() => sse.get('panel') === 1, 'TraeX panel did not start streaming');
  await enterBackground(panel);
  heldStreams.add('panel');
  collaborationModes.set('panel', 'plan');
  // A frozen tab can cross the deadline without running any background timers.
  const frozenUntil = await panel.evaluate(() => Date.now()) + PAGE_REALTIME_IDLE_MS + 1;
  await context.clock.setSystemTime(frozenUntil);
  await changeVisibility(panel, true);
  const overlay = panel.locator('.virtual-chat-list__connection[data-state="connecting"]');
  await overlay.waitFor();
  await waitFor(() => sse.get('panel') === 0 && pendingStreams.has('panel'), 'the frozen tab did not replace its old stream');
  assert.equal(await panel.getByRole('dialog').count(), 0);
  assert.equal(await panel.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await overlay.evaluate((element) => getComputedStyle(element).pointerEvents), 'none');
  assert.deepEqual(await overlay.boundingBox(), await panel.locator('.virtual-chat-list__scroller').boundingBox());
  await panel.locator('.weacon-chat-mode').filter({ hasText: /^Plan$/ }).waitFor();
  pendingStreams.get('panel')();
  await overlay.waitFor({ state: 'detached' });
  assert.equal(sse.get('panel'), 1);
  await panel.close();

  const claude = await open('claude', '&panel&claude');
  const composer = claude.locator('.weacon-chat-input-area textarea');
  await waitFor(() => sse.get('claude') === 1, 'Claude panel did not start streaming');
  await enterBackground(claude);
  await claude.clock.fastForward(PAGE_REALTIME_IDLE_MS + 1);
  await waitFor(() => sse.get('claude') === 0, 'Claude panel did not pause');
  heldStreams.add('claude');
  await changeVisibility(claude, true);
  await claude.getByText('正在恢复实时连接…').waitFor();
  await composer.fill('恢复连接时仍可继续写草稿');
  await waitFor(() => pendingStreams.has('claude'), 'Claude SSE reconnect did not start');
  pendingStreams.get('claude')();
  await claude.getByText('正在恢复实时连接…').waitFor({ state: 'detached' });
  assert.equal(await composer.inputValue(), '恢复连接时仍可继续写草稿');
  await claude.close();

  const unavailable = await open('unavailable', '&panel');
  await waitFor(() => (streamRequests.get('unavailable') ?? 0) > 0, 'SSE 503 was not exercised');
  const beforeReturn = historyRequests.get('unavailable');
  await enterBackground(unavailable);
  collaborationModes.set('unavailable', 'plan');
  await changeVisibility(unavailable, true);
  await waitFor(() => historyRequests.get('unavailable') > beforeReturn, 'returning to a 503 stream did not reload history');
  await unavailable.locator('.weacon-chat-mode').filter({ hasText: /^Plan$/ }).waitFor();
  await unavailable.getByText('实时连接暂不可用').waitFor();
  assert.equal(await unavailable.getByText('正在恢复实时连接…').count(), 0);
  failingStreams.delete('unavailable');
  await enterBackground(unavailable);
  await changeVisibility(unavailable, true);
  await waitFor(() => sse.get('unavailable') === 1, 'the stream did not recover after the outage cleared');
  await unavailable.getByText('实时连接暂不可用').waitFor({ state: 'detached' });

  assert.deepEqual(errors, []);
  console.log('PASS: five-minute expiry, automatic SSE and Shell recovery, scoped light/dark overlay, draft preservation, TraeX mode and SSE 503 fallback');
} finally {
  await browser?.close();
  ws.close();
  server.closeAllConnections();
  server.close();
}
