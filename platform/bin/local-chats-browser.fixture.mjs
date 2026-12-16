// Isolated fixture: actual tree and both history panels; no database, login, or model call.
// node bin/local-chats-browser.fixture.mjs /tmp/weacon-dsh-browser
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(path.resolve(process.argv[2] || '/tmp/weacon-dsh-browser'), 'package.json'));
const { build } = await import(pathToFileURL(require.resolve('esbuild')).href);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-ui-'));
const source = (name) => JSON.stringify(path.join(root, name));
const entry = path.join(temporary, 'fixture.tsx');
fs.writeFileSync(entry, `
import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ThemeProvider,useTheme} from ${source('theme/ThemeProvider.tsx')};
import {TeamSpaceContext} from ${source('app/(shell)/TeamSpaceContext.tsx')};
import {NotificationProvider} from ${source('app/lib/NotificationContext.tsx')};
import {LocalChatTree} from ${source('app/components/LocalChatTree.tsx')};
import ClaudeChatPanel from ${source('app/tasks-claude-chat-panel.tsx')};
import AppServerChatPanel from ${source('app/tasks-app-server-chat-panel.tsx')};
import {TreeExpandButton} from ${source('app/components/TreeExpandButton.tsx')};
import taskTreeRowStyles from ${source('app/components/TaskTreeRow.module.css')};
import {DesktopOutlined} from '@ant-design/icons';
import {Typography} from 'antd';
import {getSemantic,typography} from ${source('theme/tokens.ts')};
function Fixture(){
 const theme=useTheme();
 const s=getSemantic(theme.mode);
 const [selected,setSelected]=useState(null);
 const [treeExpanded,setTreeExpanded]=useState(true);
 const context={user:{id:'owner',name:'Owner',email:'owner@example.test'},teams:[],scope:{kind:'personal'},loading:false,selectedTeam:null,selectScope:()=>{},refreshTeams:async()=>{},acceptCreatedTeam:()=>{},agentUpdateStatus:null,reportAgentUpdateStatus:()=>{}};
 const props=selected?{chatId:selected.chat.chat_id,taskId:selected.task.task_id,devboxName:'Fixture DevBox',taskName:selected.task.name,repos:[],readOnly:true,externalSession:true,initialRunState:'idle'}:null;
 return <TeamSpaceContext.Provider value={context}><NotificationProvider ownerSsoId={null}>
 <button onClick={theme.toggle}>切换主题</button><div style={{display:'flex',height:'90vh',minHeight:0}}>
 <aside data-local-tree-sidebar style={{width:340,minWidth:260,flexShrink:0,overflow:'auto',fontSize:typography.fontSize.base}}>
 <div data-local-tree-device className={taskTreeRowStyles.row}>
 <TreeExpandButton expanded={treeExpanded} label={(treeExpanded?'收起':'展开')+'开发机「Fixture DevBox」'} onToggle={()=>setTreeExpanded(value=>!value)}/>
 <DesktopOutlined style={{color:s.textTertiary,fontSize:typography.fontSize.base,width:typography.fontSize.base,flexShrink:0}}/>
 <Typography.Text data-local-tree-device-label strong style={{flex:1}} ellipsis>Fixture DevBox</Typography.Text>
 </div>
 {treeExpanded?<div className={taskTreeRowStyles.children}><LocalChatTree agentId="fixture-agent" selectedChatId={selected?.chat.chat_id??null} onSelect={(chat,task)=>setSelected({chat,task})}/></div>:null}
 </aside>
 <main style={{flex:1,minWidth:0}}>{props?(['codex','pi'].includes(selected.chat.provider)?<AppServerChatPanel key={selected.chat.chat_id} {...props} providerName={selected.chat.provider==='pi'?'Pi':'Codex'}/>:<ClaudeChatPanel key={selected.chat.chat_id} {...props}/>):<p>请选择本地对话</p>}</main>
 </div></NotificationProvider></TeamSpaceContext.Provider>;
}
createRoot(document.getElementById('root')).render(<ThemeProvider><Fixture/></ThemeProvider>);
`);
await build({ entryPoints: [entry], outfile: path.join(temporary, 'bundle.js'), bundle: true, platform: 'browser', format: 'iife',
  jsx: 'automatic', nodePaths: [path.join(root, 'node_modules')], tsconfig: path.join(root, 'tsconfig.json'),
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), 'process.env.NEXT_PUBLIC_BASE_PATH': JSON.stringify('') },
});
const calls = [];
const streams = new Set();
let revision = 1;
let unavailable = false;
const chat = (provider, taskId, title, chatId) => ({ chat_id: chatId, task_id: taskId, provider, title,
  chat_kind: 'local-chat', owner_sso_id: 'owner', status: null, running: false, run_state: 'idle', created_at: '2026-11-12T01:00:00Z' });
const branch = (taskId, branchName, chats) => ({ branchName, branchKind: branchName === 'default' ? 'non_git' : 'branch',
  task: { task_id: taskId, owner_sso_id: 'owner', agent_id: 'fixture-agent', name: branchName, workspace_kind: 'local', repos: [] }, chats });
const folders = [
  { folderId: 'folder-one', agentId: 'fixture-agent', agentName: 'Fixture DevBox', name: 'payments', cwdAbsolute: '/home/alice/work/payments',
    tasks: [branch('task-one', 'feat/refund', [chat('codex', 'task-one', '完善退款异常处理', 'chat-codex'), chat('claude-code', 'task-one', '排查退款重试逻辑', 'chat-claude'), chat('pi', 'task-one', 'Pi 原生对话', 'chat-pi')])] },
  { folderId: 'folder-two', agentId: 'fixture-agent', agentName: 'Fixture DevBox', name: 'payments', cwdAbsolute: '/home/alice/notes/payments',
    tasks: [branch('task-two', 'default', [chat('codex', 'task-two', '整理周报', 'chat-notes')])] },
];
function history(chatId) {
  const claude = chatId === 'chat-claude';
  return { ok: true, historySource: 'devbox-session', callbackCursor: 0, events: [
    { action_id: `native-${chatId}`, type: 'started', created_at: '2026-11-12T01:00:00Z', payload: { text: `${claude ? 'Claude' : 'Codex'}首问`, native: true } },
    { action_id: `native-${chatId}`, type: 'progress', created_at: '2026-11-12T01:00:01Z', payload: { seq: revision, event: claude
      ? { type: 'assistant', message: { content: [{ type: 'text', text: `Claude历史回复 ${revision}` }] } }
      : { method: 'item/completed', params: { item: { id: 'answer', type: 'agentMessage', text: `Codex历史回复 ${revision}` } } } } },
  ] };
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://fixture');
  if (url.pathname === '/bundle.js') { res.setHeader('content-type', 'application/javascript'); fs.createReadStream(path.join(temporary, 'bundle.js')).pipe(res); return; }
  if (url.pathname === '/bundle.css') { res.setHeader('content-type', 'text/css'); fs.createReadStream(path.join(temporary, 'bundle.css')).pipe(res); return; }
  if (url.pathname === '/calls') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(calls)); return; }
  if (url.pathname === '/offline' || url.pathname === '/online') { unavailable = url.pathname === '/offline'; res.end('ok'); return; }
  if (url.pathname === '/update') {
    revision++;
    for (const stream of streams) stream.write(`data: ${JSON.stringify({ stage: 'local-chat-updated', payload: { sequence: revision } })}\n\n`);
    res.end('ok'); return;
  }
  if (url.pathname.startsWith('/api/')) {
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    if (url.pathname.endsWith('/stream')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': connected\n\n'); streams.add(res);
      req.on('close', () => streams.delete(res)); return;
    }
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/tasks/local-tree') {
      const level = url.searchParams.get('level');
      const folder = folders.find(item => item.folderId === url.searchParams.get('folderId'));
      const items = level === 'folders' ? folders.map(({ tasks, ...item }) => item)
        : level === 'branches' ? (folder?.tasks || []).map(({ chats, ...item }) => ({ ...item, chatCount: chats.length }))
        : (folder?.tasks.find(item => item.task.task_id === url.searchParams.get('taskId'))?.chats || []);
      res.end(JSON.stringify(level ? { ok: true, items, nextCursor: null } : { ok: true, folders, nextCursor: null })); return;
    }
    if (url.pathname.endsWith('/history')) {
      if (unavailable) { res.writeHead(503); res.end(JSON.stringify({ ok: false, error: '来源设备离线' })); }
      else res.end(JSON.stringify(history(url.pathname.split('/')[4])));
      return;
    }
    res.writeHead(409); res.end(JSON.stringify({ ok: false, error: 'unexpected fixture API request' })); return;
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/bundle.css"><title>local chats fixture</title><div id="root"></div><script>window.process={env:{NODE_ENV:"development",__NEXT_ROUTER_BASEPATH:""}};</script><script src="/bundle.js"></script></html>');
});
server.listen(0, '127.0.0.1', () => console.log(`LOCAL_CHATS_UI_FIXTURE=http://127.0.0.1:${server.address().port} PID=${process.pid}`));
function stop() { for (const stream of streams) stream.end(); server.close(() => { fs.rmSync(temporary, { recursive: true, force: true }); process.exit(0); }); }
process.once('SIGINT', stop); process.once('SIGTERM', stop);
