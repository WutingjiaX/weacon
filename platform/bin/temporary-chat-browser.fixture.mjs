// Isolated browser acceptance fixture: real shell, drawer, task tabs and provider panels.
// No database, Agent or model is contacted. Usage: node bin/temporary-chat-browser.fixture.mjs [esbuild-prefix]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(path.resolve(process.argv[2] || '/tmp/weacon-dsh-browser'), 'package.json'));
const { build } = await import(pathToFileURL(require.resolve('esbuild')).href);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-temporary-chat-ui-'));
const file = (relative) => JSON.stringify(path.join(root, relative));
const entry = path.join(temporary, 'fixture.tsx');
fs.writeFileSync(entry, `
import {createRoot} from 'react-dom/client';
import {useCallback,useState} from 'react';
import {Button,Tooltip} from 'antd';
import {MessageOutlined} from '@ant-design/icons';
import {requestRightPanel} from ${file('app/lib/rightPanelPreferences.ts')};
import {ThemeProvider} from ${file('theme/ThemeProvider.tsx')};
import {TeamSpaceContext} from ${file('app/(shell)/TeamSpaceContext.tsx')};
import {NotificationProvider} from ${file('app/lib/NotificationContext.tsx')};
import {AppShell} from ${file('app/components/AppShell.tsx')};
import {TaskRightPanel} from ${file('app/components/TaskRightPanel.tsx')};
import ${file('app/chat-mobile.css')};
import ClaudeChatPanel from ${file('app/tasks-claude-chat-panel.tsx')};
import AppServerChatPanel from ${file('app/tasks-app-server-chat-panel.tsx')};
const user={id:'fixture-user',ssoId:'fixture-user',name:'测试用户',email:null,username:'fixture',avatar:null};
const team={user,teams:[],scope:{kind:'personal'},loading:false,scopeReady:true,selectedTeam:null,
 selectScope(){},async refreshTeams(){},acceptCreatedTeam(){},agentUpdateStatus:null,reportAgentUpdateStatus(){}};
if(!localStorage.getItem('temporary-fixture-initialized')){
 localStorage.setItem('weacon.right-panel.open','1');localStorage.setItem('weacon.right-panel.tab','temporary-chat');
 localStorage.setItem('weacon.right-panel.width','420');localStorage.setItem('temporary-fixture-initialized','1');
}
function Fixture(){
 const [main,setMain]=useState(()=>localStorage.getItem('temporary-fixture-main')||'');
 const [entryTask,setEntryTask]=useState(()=>localStorage.getItem('temporary-fixture-entry-task')||'fixture-task');
 const [temporaryChatRequest,setTemporaryChatRequest]=useState(null);
 const consume=useCallback(id=>setTemporaryChatRequest(current=>current?.requestId===id?null:current),[]);
 const select=(value,entry='fixture-task')=>{localStorage.setItem('temporary-fixture-main',value);localStorage.setItem('temporary-fixture-entry-task',entry);setMain(value);setEntryTask(entry);setTemporaryChatRequest(null)};
 const ownerTask=main==='main-d'||main==='main-e'?'fixture-task-b':'fixture-task';
 const sideChatAction=<Tooltip title="打开侧边对话"><Button type="text" size="small" aria-label="侧边对话" icon={<MessageOutlined/>} onClick={()=>{
  setTemporaryChatRequest({mainChatId:main,requestId:crypto.randomUUID()});requestRightPanel('temporary-chat');
 }}/></Tooltip>;
 const panelProps={taskId:ownerTask,taskName:'工作区',devboxName:'测试设备',repos:['demo'],sideChatAction};
 return <ThemeProvider><TeamSpaceContext.Provider value={team}>
 <NotificationProvider ownerSsoId="fixture-user"><AppShell activeKey="tasks" title="临时对话验收" navItems={[]}
  fullBleed user={user} rightPanel={<TaskRightPanel taskId={entryTask} chatId={main||undefined} temporaryChatRequest={temporaryChatRequest} onTemporaryChatConsumed={consume} agentId="fixture-agent" agentIp="127.0.0.1"/>}>
  <main style={{height:'100%',display:'flex',flexDirection:'column'}}><nav style={{padding:16,flexShrink:0}}>
    <button onClick={()=>select('')}>工作区看板</button>
    <button onClick={()=>select('main-a')}>主对话 A（Claude）</button>
    <button onClick={()=>select('main-b')}>主对话 B（Codex）</button>
    <button onClick={()=>select('main-c')}>主对话 C（Claude）</button>
    <button onClick={()=>select('main-d')}>A 树打开 B Claude</button>
    <button onClick={()=>select('main-d','fixture-task-b')}>B 入口打开 B Claude</button>
    <button onClick={()=>select('main-e')}>A 树打开 B Codex</button>
    <button onClick={()=>select('main-e','fixture-task-b')}>B 入口打开 B Codex</button>
  </nav><div style={{flex:1,minHeight:0}}>{!main?<p>请在左侧选择主对话</p>:(main==='main-b'||main==='main-e')
    ?<AppServerChatPanel key={main} chatId={main} {...panelProps}/>:<ClaudeChatPanel key={main} chatId={main} {...panelProps}/>}</div></main>
 </AppShell></NotificationProvider></TeamSpaceContext.Provider></ThemeProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture/>);
`);
await build({ entryPoints: [entry], outfile: path.join(temporary, 'bundle.js'), bundle: true, platform: 'browser', format: 'iife',
  jsx: 'automatic', nodePaths: [path.join(root, 'node_modules')], tsconfig: path.join(root, 'tsconfig.json'),
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), 'process.env.NEXT_PUBLIC_BASE_PATH': JSON.stringify('') },
  plugins: [{ name: 'fixture-navigation', setup(builder) {
    builder.onResolve({ filter: /^next\/(navigation|link)$/ }, (args) => ({ path: args.path, namespace: 'fixture-navigation' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture-navigation' }, (args) => ({ contents: args.path.endsWith('navigation')
      ? `export const useRouter=()=>({push(){},replace(){},refresh(){},prefetch(){}}); export const usePathname=()=>'/tasks'; export const useSearchParams=()=>new URLSearchParams(location.search);`
      : `import React from 'react';export default function Link({children,prefetch,replace,scroll,...props}){return React.createElement('a',props,children)}`,
    resolveDir: root, loader: 'js' }));
  } }],
});

const calls = [], chats = new Map(), streams = new Map(), slots = new Map();
const mains = new Map(['main-a','main-b','main-c','main-d','main-e'].map((id) => [id, { chat_id:id, task_id:id==='main-d'||id==='main-e'?'fixture-task-b':'fixture-task', provider:id==='main-b'||id==='main-e'?'codex':'claude-code', session_id:null, running:false, run_state:'idle' }]));
let sequence = 0;
const view = (mainId) => ({ ok: true, mainChat: {chatId: mainId, provider: mains.get(mainId).provider}, task: { taskId: mains.get(mainId).task_id, name: mains.get(mainId).task_id, repos: ['demo'], agentId: 'fixture-agent' },
  chat: slots.get(mainId)?.current ?? null, generation: slots.get(mainId)?.generation ?? 0, state: 'ready', readOnly: false, supportedProviders: ['claude-code', 'codex'] });
const findChat = (chatId) => mains.get(chatId) ?? [...slots.values()].map((slot)=>slot.current).find((chat)=>chat.chat_id===chatId);

function emit(chatId, stage, payload, actionId) {
  const row = { id: ++sequence, actionId, stage, payload, createdAt: new Date().toISOString() };
  if (!chats.has(chatId)) chats.set(chatId, []);
  chats.get(chatId).push(row);
  for (const stream of streams.get(chatId) ?? []) stream.write(`data: ${JSON.stringify(row)}\n\n`);
}
function acceptMessage(chatId, requestId, text) {
    const current = findChat(chatId);
    current.running = true; current.run_state = 'running'; current.session_id ??= `session-${chatId}`;
    emit(chatId, 'started', { seq: 0, text, messageId: requestId, sessionId: current.session_id }, requestId);
    setTimeout(() => {
      if (findChat(chatId) !== current) return;
      const reply = `已收到：${text}`;
      const event = current.provider === 'claude-code'
        ? { type: 'assistant', uuid: `assistant-${requestId}`, message: { id: `assistant-${requestId}`, content: [{ type: 'text', text: reply }] } }
        : { method: 'item/completed', params: { threadId: current.session_id, item: { type: 'agentMessage', id: `assistant-${requestId}`, text: reply } } };
      emit(chatId, 'progress', { seq: 1, event, sessionId: current.session_id }, requestId);
      current.running = false; current.run_state = 'idle';
      emit(chatId, 'chat-done', { seq: 2, sessionId: current.session_id }, requestId);
    }, 450);
  return { ok: true, sessionId: current.session_id };
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/bundle.js' || url.pathname === '/bundle.css') {
    res.setHeader('content-type', url.pathname.endsWith('css') ? 'text/css' : 'application/javascript');
    fs.createReadStream(path.join(temporary, url.pathname.slice(1))).pipe(res); return;
  }
  if (url.pathname === '/calls') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ calls, slots: Object.fromEntries(slots), mains: Object.fromEntries(mains) })); return; }
  const asset = path.resolve(root, 'public', `.${url.pathname}`);
  if (asset.startsWith(path.join(root, 'public') + path.sep) && fs.existsSync(asset) && fs.statSync(asset).isFile()) {
    res.setHeader('content-type', asset.endsWith('.svg') ? 'image/svg+xml' : 'image/png');
    fs.createReadStream(asset).pipe(res); return;
  }
  if (!url.pathname.startsWith('/api/')) {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Temporary chat browser fixture</title><link rel="stylesheet" href="/bundle.css"><style>html,body,#root{margin:0;height:100%;min-height:0}*{box-sizing:border-box}</style><div id="root"></div><script src="/bundle.js"></script></html>'); return;
  }
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  calls.push({ path: req.url, method: req.method, body });
  const json = (value, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
  const temporaryMatch = url.pathname.match(/^\/api\/tasks\/chat\/(main-[abcde])\/temporary-chat$/);
  if (temporaryMatch) {
    const mainId = temporaryMatch[1];
    if (req.method === 'POST') {
      if (Object.hasOwn(body, 'provider')) { json({ok:false,error:'provider must be inherited'},400);return; }
      const old = slots.get(mainId);
      if (old) chats.delete(old.current.chat_id);
      const generation = (old?.generation ?? 0)+1;
      const current = { chat_id: `temporary-${mainId}-${generation}`, task_id: mains.get(mainId).task_id, provider: mains.get(mainId).provider, session_id: null, title: '临时对话', running: false, run_state: 'idle' };
      slots.set(mainId, { generation, current }); chats.set(current.chat_id, []);
      json({ ...view(mainId), resetRequestId: body.requestId });
    } else json(view(mainId));
    return;
  }
  if (url.pathname === '/api/tasks/chat/send') {
    const { chatId, requestId, text } = body;
    if (!findChat(chatId)) { json({ ok: false, error: 'obsolete chat' }, 409); return; }
    json(acceptMessage(chatId, requestId, text));
    return;
  }
  const chatMatch = url.pathname.match(/^\/api\/tasks\/chat\/([^/]+)\/([^/]+)$/);
  if (chatMatch) {
    const [, chatId, action] = chatMatch;
    const current = findChat(chatId);
    if (action === 'stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': fixture connected\n\n');
      const group = streams.get(chatId) ?? new Set(); streams.set(chatId, group); group.add(res);
      req.on('close', () => group.delete(res)); return;
    }
    if (action === 'history') { json({ ok: true, historySource: 'native', callbackCursor: sequence,
      events: (chats.get(chatId) ?? []).map((row) => ({ id: row.id, action_id: row.actionId, type: row.stage, payload: row.payload, created_at: row.createdAt })) }); return; }
    if (action === 'composer' && current?.task_id==='fixture-task-b' && !['owner-b-src','owner-b-next'].includes(url.searchParams.get('cwdPath'))) { json({ok:false,error:'wrong Task cwd'},400); return; }
    if (action === 'composer') { json({ ok: true, commands: [{ name: 'model', description: '选择模型' }], models: [{ id: 'fixture-model', model: 'fixture-model', displayName: '测试模型', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
      currentModel: 'fixture-model', defaultModel: 'fixture-model', settings: { cwdPath: url.searchParams.get('cwdPath') || '.', model: 'fixture-model', effort: 'high' }, sessionInitialized: Boolean(current?.session_id) }); return; }
    if (action === 'resume-command') { json({ ok: true, command: null }); return; }
    if (action === 'directories') { json({ ok: true, directories: current?.task_id==='fixture-task-b'?['owner-b-src','owner-b-next']:['demo'] }); return; }
    if (action === 'queue') {
      if (req.method === 'POST') {
        if (!findChat(chatId)) { json({ ok: false, error: 'obsolete chat' }, 409); return; }
        acceptMessage(chatId, body.id, body.text);
      }
      json({ ok: true, items: [] }); return;
    }
    if (action === 'interaction') { json({ ok: true, active: false, turnActive: Boolean(current?.running), capability: { supported: true } }); return; }
    if (action === 'context') { json({ ok: true, refreshed: false }); return; }
    if (action === 'mentions') { json({ ok: true, mentions: [] }); return; }
    if (action === 'codex-models') { json({ ok: true, enabled: false, personal: false, models: [] }); return; }
    if (action === 'command') { json({ ok: true, settings: body.args ?? {} }); return; }
  }
  if (url.pathname === '/api/notifications') { json({ ok: true, items: [], unread: 0, throughId: 0, chatCompletions: [] }); return; }
  if (/^\/api\/tasks\/fixture-task(?:-b)?\/git$/.test(url.pathname)) { json({ ok: true, repositories: [] }); return; }
  if (/^\/api\/tasks\/fixture-task(?:-b)?\/files$/.test(url.pathname)) { json({ ok: true, entries: [], path: '.' }); return; }
  if (url.pathname === '/api/analytics/events') { json({ ok: true }); return; }
  json({ ok: false, error: `Unmocked fixture endpoint: ${req.url}` }, 404);
});
server.listen(0, '127.0.0.1', () => console.log(`TEMPORARY_CHAT_UI_FIXTURE=http://127.0.0.1:${server.address().port} PID=${process.pid}`));
function stop() {
  for (const group of streams.values()) for (const stream of group) stream.end();
  server.close(() => { fs.rmSync(temporary, { recursive: true, force: true }); process.exit(0); });
}
process.once('SIGINT', stop); process.once('SIGTERM', stop);
