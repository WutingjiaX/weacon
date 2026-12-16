// Isolated browser fixture for real local-tree navigation hooks. No database or Agent calls.
// node bin/local-chat-reveal-browser.fixture.mjs /tmp/weacon-dsh-browser
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(path.resolve(process.argv[2] || '/tmp/weacon-dsh-browser'), 'package.json'));
const { build } = await import(pathToFileURL(require.resolve('esbuild')).href);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-local-reveal-'));
const source = (name) => JSON.stringify(path.join(root, name));
const entry = path.join(temporary, 'fixture.tsx');
fs.writeFileSync(entry, `
import {useEffect,useState,StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {App} from 'antd';
import {ThemeProvider} from ${source('theme/ThemeProvider.tsx')};
import {LocalChatTree} from ${source('app/components/LocalChatTree.tsx')};
import {TreeExpandButton} from ${source('app/components/TreeExpandButton.tsx')};
import {TaskArchiveSection} from ${source('app/components/TaskArchiveSection.tsx')};
import {useChatLinkContext} from ${source('app/lib/useChatLinkContext.ts')};
import {useTaskChatReveal} from ${source('app/tasks-chat-reveal.ts')};
function readSelection(){const q=new URLSearchParams(location.search);return {taskId:q.get('task'),chatId:q.get('chat')};}
function Fixture(){
 const [selection,setSelection]=useState(readSelection);
 const [context,setContext]=useChatLinkContext(selection);
 const [collapsed,setCollapsed]=useState({agent:true});
 const [,setParents]=useState({});
 const [archives,setArchives]=useState({});
 const archiveOpen=archives.agent===true;
 const {localReveal,dismissLocalReveal,containerRef}=useTaskChatReveal({selection,task:null,chat:context?.chat??null,
   localTreePath:context?.localTreePath,setCollapsedAgents:setCollapsed,setExpandedSubagentParents:setParents,setExpandedArchivedAgents:setArchives});
 useEffect(()=>{const pop=()=>setSelection(readSelection());window.addEventListener('popstate',pop);return ()=>window.removeEventListener('popstate',pop);},[]);
 const navigate=(taskId,chatId)=>{history.pushState(null,'','?'+new URLSearchParams({task:taskId,chat:chatId}));setSelection({taskId,chatId});};
 const toggle=()=>{if(!collapsed.agent)dismissLocalReveal();setCollapsed(v=>({...v,agent:!v.agent}));};
 const localTree=(archived=false)=><LocalChatTree agentId="agent" archived={archived} selectedChatId={selection.chatId}
 reveal={Boolean(localReveal?.archived)===archived?localReveal:null} onRevealCancelled={dismissLocalReveal}
 onSelect={(chat,task,localTreePath)=>{setContext({chat,task,localTreePath,readOnly:true});navigate(task.task_id,chat.chat_id);}}/>;
 return <App><input aria-label="正文输入"/><button onClick={()=>navigate('task-b','chat-b')}>打开另一对话</button>
 <div style={{display:'flex'}}><aside ref={containerRef} data-tree-sidebar data-reveal-pending={!!localReveal}
   style={{height:220,width:360,overflow:'auto',marginTop:24}}>
 <TreeExpandButton expanded={!collapsed.agent} label={(collapsed.agent?'展开':'收起')+'开发机'} onToggle={toggle}/>
 {!collapsed.agent?<>
 {localTree()}
 <div data-managed-task="active">普通 Task</div>
 {archiveOpen?<div data-managed-task="archived">归档 Task</div>:null}
 <TaskArchiveSection expanded={archiveOpen} archivedTaskCount={1} onToggle={()=>{
   if(archiveOpen&&localReveal?.archived)dismissLocalReveal();setArchives(v=>({...v,agent:!archiveOpen}));
 }}>{localTree(true)}</TaskArchiveSection>
 </>:null}
 </aside><main data-selected-chat={context?.chat.chat_id}>{context?.chat.title}</main></div></App>;
}
createRoot(document.getElementById('root')).render(<StrictMode><ThemeProvider><Fixture/></ThemeProvider></StrictMode>);
`);
await build({ entryPoints: [entry], outfile: path.join(temporary, 'bundle.js'), bundle: true, platform: 'browser', format: 'iife',
  jsx: 'automatic', nodePaths: [path.join(root, 'node_modules')], tsconfig: path.join(root, 'tsconfig.json'),
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), 'process.env.NEXT_PUBLIC_BASE_PATH': JSON.stringify('') },
});

const calls = [];
const folder = (folderId, name = 'payments') => ({ folderId, agentId: 'agent', agentName: 'Device', name, cwdAbsolute: `/work/${folderId}` });
const folders = [...Array.from({ length: 25 }, (_, i) => folder(`filler-${i}`, `目录 ${i}`)), folder('folder-a'), folder('folder-b')];
const task = (id) => ({ task_id: id, agent_id: 'agent', owner_sso_id: 'owner', workspace_kind: 'local', repos: [], created_at: '2026-11-15' });
const chat = (id, taskId) => ({ chat_id: id, task_id: taskId, chat_kind: 'local-chat', title: id,
  provider: 'codex', owner_sso_id: 'owner', created_at: '2026-11-15', run_state: 'idle' });
const branch = (id, branchName = 'main') => ({ task: task(id), branchName, branchKind: 'branch', chatCount: 3 });
const paths = { 'chat-a': { agentId: 'agent', folderId: 'folder-a', taskId: 'task-a', chatId: 'chat-a' },
  'chat-b': { agentId: 'agent', folderId: 'folder-b', taskId: 'task-b', chatId: 'chat-b' } };
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://fixture');
  if (url.pathname === '/bundle.js' || url.pathname === '/bundle.css') {
    res.setHeader('content-type', url.pathname.endsWith('js') ? 'application/javascript' : 'text/css');
    fs.createReadStream(path.join(temporary, url.pathname.slice(1))).pipe(res); return;
  }
  if (url.pathname === '/new-session') {
    if (!folders.some(f => f.folderId === 'folder-next')) {
      folders.push({ ...folder('folder-next'), cwdAbsolute: '/work/folder-a' });
      paths['chat-next'] = { agentId: 'agent', folderId: 'folder-next', taskId: 'task-next', chatId: 'chat-next' };
    }
    res.end('ok'); return;
  }
  if (url.pathname === '/calls') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(calls)); return; }
  if (url.pathname.startsWith('/api/')) {
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    res.setHeader('content-type', 'application/json');
    const archive = url.pathname.match(/^\/api\/tasks\/local-folders\/([^/]+)\/archive$/);
    if (archive && req.method === 'POST') {
      const found = folders.find(f => f.folderId === archive[1]);
      if (!found) { res.writeHead(404); res.end(JSON.stringify({ok:false})); return; }
      found.archivedAt ||= '2026-11-30T08:20:00.000Z';
      for (const p of Object.values(paths)) if (p.folderId === found.folderId) p.archived = true;
      res.end(JSON.stringify({ok:true, folderId:found.folderId, archivedAt:found.archivedAt})); return;
    }
    if (url.pathname === '/api/tasks/local-tree') {
      const q = url.searchParams, level = q.get('level'), folderId = q.get('folderId'), taskId = q.get('taskId');
      const archived = q.get('archived') === 'true';
      const available = folders.filter(f => Boolean(f.archivedAt) === archived);
      const items = level === 'folders' ? available : !available.some(f => f.folderId === folderId) ? [] : level === 'branches'
        ? [branch('decoy', 'other'), branch(folderId === 'folder-a' ? 'task-a' : folderId === 'folder-next' ? 'task-next' : 'task-b')]
        : [chat('decoy-1', taskId), chat('decoy-2', taskId), chat(taskId === 'task-a' ? 'chat-a' : taskId === 'task-next' ? 'chat-next' : 'chat-b', taskId)];
      const offset = Number(q.get('after') || 0), size = level === 'folders' ? 10 : 1;
      res.end(JSON.stringify({ ok: true, items: items.slice(offset, offset + size), nextCursor: offset + size < items.length ? String(offset + size) : null })); return;
    }
    const treePath = paths[url.pathname.split('/').at(-1)];
    if (treePath) { res.end(JSON.stringify({ ok: true, chat: chat(treePath.chatId, treePath.taskId), task: task(treePath.taskId), readOnly: true, localTreePath: treePath })); return; }
    res.writeHead(404); res.end(JSON.stringify({ ok: false })); return;
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><meta charset="utf-8"><link rel="stylesheet" href="/bundle.css"><div id="root"></div><script src="/bundle.js"></script></html>');
});
server.listen(0, '127.0.0.1', () => console.log(`LOCAL_CHAT_REVEAL_FIXTURE=http://127.0.0.1:${server.address().port}`));
function stop() { server.close(() => { fs.rmSync(temporary, { recursive: true, force: true }); process.exit(0); }); }
process.once('SIGINT', stop); process.once('SIGTERM', stop);
