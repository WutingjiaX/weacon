// Offline real React/antd browser regression; no Platform, RDS or Agent traffic.
// Run: node bin/composer-chat-tree.browser.mjs
import { reactBrowser } from '../../tests/react-browser.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-chat-tree-'));
const session = `chat-tree-${process.pid}`;
const cli = (args) => execFileSync('playwright-cli', [`-s=${session}`, ...args], { encoding: 'utf8', timeout: 60_000, cwd: temp });
const sources = Object.fromEntries(Object.entries({
  tokens: 'theme/tokens.ts', order: 'app/lib/taskTreeOrder.ts', model: 'app/lib/composerChatTree.ts',
  hook: 'app/components/useComposerChatTree.ts', tree: 'app/components/ComposerChatTree.tsx',
  provider: 'module/tasks/providers.ts', marks: 'app/components/agentProviderMarks.ts',
  icon: 'app/components/AgentProviderIcon.tsx', match: 'app/components/ComposerMatchText.tsx', skills: 'app/lib/skillSearch.mjs',
}).map(([key, file]) => [key, ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
}).outputText]));

const fixture = `(() => {
 const R=window.React;const sources=${JSON.stringify(sources)};
 window.test={requests:[],pending:{},selected:[],mode:'light'};
 const modules={'react':R,'antd':window.antd,'@ant-design/icons':window.icons,
 '@/theme/ThemeProvider':{useTheme:()=>({mode:window.test.mode})},'./basePath':{withBase:p=>'/weacon'+p}};
 const load=key=>{const exports={};new Function('exports','require',sources[key])(exports,name=>{if(!(name in modules))throw Error('missing '+name);return modules[name]});return exports};
 const tokens=load('tokens');modules['@/theme/tokens']=tokens;
 modules['./taskTreeOrder']=load('order');modules['../lib/composerChatTree']=load('model');
 modules['./useComposerChatTree']=load('hook');modules['@/module/tasks/providers']=load('provider');
 modules['./agentProviderMarks']=load('marks');modules['./AgentProviderIcon']=load('icon');
 modules['../lib/skillSearch.mjs']=load('skills');modules['./ComposerMatchText']=load('match');
 const {ComposerChatTree}=load('tree');
 const chat=(id,extra={})=>({chat_id:id,title:id,provider:'codex',session_id:'session-'+id,created_at:'2026-01-01',...extra});
 window.fetch=(raw,{signal})=>new Promise((resolve,reject)=>{
  const url=new URL(raw,'https://offline.test');window.test.requests.push(url.pathname+url.search);
  const reply=body=>resolve({ok:true,json:async()=>({ok:true,...body})});
  const fail=error=>resolve({ok:false,json:async()=>({ok:false,error})});
  signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});
  if(url.pathname.endsWith('/chat/source')||url.pathname.endsWith('/chat/different'))return reply({task:{task_id:'current',agent_id:'b',name:'dev',workspace_kind:'task'}});
  if(url.pathname.endsWith('/agents'))return reply({agents:[{agent_id:'a',name:'0 Weacon Online',access_role:'owner'},{agent_id:'b',name:'1 Weacon 123',access_role:'owner'}]});
  if(url.pathname.endsWith('/tasks'))return reply({tasks:url.searchParams.get('agentId')==='b'?[{task_id:'other',agent_id:'b',name:'ui 升级',created_at:'2026-02-01',pinned_at:'2026-02-02'},{task_id:'current',agent_id:'b',name:'dev',created_at:'2026-01-01'}]:[{task_id:'remote',agent_id:'a',name:'远端任务',created_at:'2026-01-01'}]});
  if(url.pathname.endsWith('/current/chats')){
   const body={chats:[chat('source'),chat('unsent',{session_id:null,pinned_at:'2026-01-03'}),...Array.from({length:10},(_,i)=>chat('chat-'+i))]};
   if(window.test.holdCurrent){window.test.pending.current={reply:()=>reply(body),signal};return;}
   return reply(body);
  }
  if(url.pathname.endsWith('/other/chats')){window.test.pending.other={reply,fail,signal};return;}
  if(url.pathname.endsWith('/remote/chats'))return reply({chats:[chat('remote-chat')]});
  if(url.pathname.endsWith('/mentions')){window.test.pending[url.searchParams.get('q')]={reply,fail,signal,after:url.searchParams.get('after')};return;}
  reject(Error('Unexpected request '+raw));
 });
 function Demo(){
  const [query,setQuery]=R.useState('');const [source,setSource]=R.useState('source');const [,redraw]=R.useState(0);
  const [activeId,setActiveId]=R.useState();const ref=R.useRef(null);
  window.test.setQuery=setQuery;window.test.setSource=setSource;
  window.test.theme=mode=>{window.test.mode=mode;redraw(n=>n+1)};
  const s=tokens.getSemantic(window.test.mode);
  return R.createElement(window.antd.ConfigProvider,{theme:tokens.getTheme(window.test.mode)},
   R.createElement('div',{style:{background:s.bgContainer,color:s.textPrimary}},
    R.createElement('div',{style:{padding:8,borderBottom:'1px solid '+s.border}},'Skill　　Agent　　User　　Chat'),
    R.createElement('div',{id:'menu',style:{maxHeight:440,overflowY:'auto'}},R.createElement(ComposerChatTree,{key:source,chatId:source,query,ref,onActiveChange:setActiveId,onSelect:item=>window.test.selected.push(item)})),
    R.createElement('textarea',{'aria-label':'消息','aria-activedescendant':activeId,defaultValue:'@',onKeyDown:e=>ref.current?.handleKeyDown(e),style:{width:'100%',padding:12,background:s.bgContainer,color:s.textPrimary,border:'1px solid '+s.border}})));
 }
 window.ReactDOM.createRoot(document.getElementById('root')).render(R.createElement(R.StrictMode,null,R.createElement(Demo)));
})()`;

const script = `async page => {
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 const check=(condition,message)=>{if(!condition)throw Error(message)};
 await page.setViewportSize({width:800,height:780});
 await page.setContent('<div id="root" style="max-width:680px;margin:20px auto;font-family:system-ui"></div>');
 for(const file of ${JSON.stringify([
  reactBrowser,
  require.resolve('dayjs/dayjs.min.js'),require.resolve('antd/dist/antd.min.js'),
  require.resolve('@ant-design/icons/package.json').replace('/package.json','/dist/index.umd.min.js'),
 ])})await page.addScriptTag({path:file});
 await page.addScriptTag({content:${JSON.stringify(fixture)}});
 const row=key=>page.locator('[data-chat-tree-key="'+key+'"]');
 await row('task:current/chat:chat-0').waitFor({timeout:5000}).catch(e=>{throw Error(errors.join(' | ')||e.message)});
 check(await page.locator('[data-chat-tree-key]').first().getAttribute('data-chat-tree-key')==='agent:b','Current device not first');
 check(await page.locator('[data-chat-tree-key]').nth(1).getAttribute('data-chat-tree-key')==='task:current','Current task not first');
 check(await row('task:current/chat:chat-0').getAttribute('aria-selected')==='true','First usable chat not active');
 check(await row('task:current/chat:unsent').getAttribute('aria-disabled')==='true','Unsent chat is selectable');
 check(await page.evaluate(()=>window.test.requests.filter(x=>x.includes('/tasks?')).length)===1,'Eager-loaded another device');
 const input=page.getByRole('textbox',{name:'消息'});await input.focus();await input.press('Enter');
 check(await page.evaluate(()=>window.test.selected[0]?.chatId)==='chat-0','Enter selected wrong chat');
 // Activate the disappearing "more" row with the keyboard, then immediately select a newly shown chat.
 for(let i=0;i<7;i++)await input.press('ArrowDown'); // after the eight visible rows, focus "more"
 await page.waitForFunction(()=>document.querySelector('[data-chat-tree-key="task:current/more"]').getAttribute('aria-selected')==='true');
 await input.press('Enter');await row('task:current/chat:chat-9').waitFor();
 check(await row('task:current/chat:chat-7').getAttribute('aria-selected')==='true','Expanding all lost focus instead of selecting the first newly shown chat');
 await input.press('Enter');
 check(await page.evaluate(()=>window.test.selected.at(-1)?.chatId)==='chat-7','Enter after expand all did not insert the new chat');
 await input.press('ArrowDown');
 check(await row('task:current/chat:chat-8').getAttribute('aria-selected')==='true','Navigation after expand all restarted from the root');
 check(await page.evaluate(()=>window.test.requests.filter(x=>x.endsWith('/current/chats')).length)===1,'Display expansion refetched chats');
 await row('task:other').click();await page.waitForFunction(()=>window.test.pending.other);
 await row('task:other').click();check(await page.evaluate(()=>window.test.pending.other.signal.aborted),'Collapse did not abort request');
 await page.evaluate(()=>window.test.pending.other.reply({chats:[{chat_id:'late',title:'late',session_id:'s',provider:'codex',created_at:'2026-01-01'}]}));
 check(await page.locator('[data-chat-tree-key$="chat:late"]').count()===0,'Late response reopened collapsed task');
 await row('task:other').click();await page.waitForFunction(()=>!window.test.pending.other.signal.aborted);
 await page.evaluate(()=>window.test.pending.other.fail('模拟加载失败'));await row('task:other/error').waitFor();
 const treeRetryCount=await page.evaluate(()=>window.test.requests.filter(x=>x.endsWith('/other/chats')).length);
 await row('task:other/error').click();
 await page.waitForFunction(n=>window.test.requests.filter(x=>x.endsWith('/other/chats')).length===n+1,treeRetryCount);
 await page.evaluate(()=>window.test.pending.other.reply({chats:[{chat_id:'recovered',title:'recovered',session_id:'s',provider:'codex',created_at:'2026-01-01'}]}));
 await row('task:other/chat:recovered').waitFor();
 check(await row('task:other').getAttribute('aria-selected')==='true','Retry left focus on a removed error row');
 await input.focus();await input.press('ArrowDown');await input.press('Enter');
 check(await page.evaluate(()=>window.test.selected.at(-1)?.chatId)==='recovered','Keyboard selection after retry failed');
 await row('task:other').click();
 await row('agent:a').click();await row('task:remote').click();await row('task:remote/chat:remote-chat').click();
 check(await page.evaluate(()=>window.test.selected.at(-1)?.chatId)==='remote-chat','Cross-device selection failed');
 await page.evaluate(()=>window.test.setQuery('old'));await page.waitForFunction(()=>window.test.pending.old);
 await page.evaluate(()=>window.test.setQuery('new'));await page.waitForFunction(()=>window.test.pending.new);
 check(await page.evaluate(()=>window.test.pending.old.signal.aborted),'Stale search not cancelled');
 await page.evaluate(()=>{window.test.pending.new.reply({items:[{kind:'chat',id:'chat:new',chatId:'new',label:'new result',provider:'codex',enabled:true,detail:'Other / Task'}],nextCursor:null});window.test.pending.old.reply({items:[{kind:'chat',id:'chat:old',chatId:'old',label:'old result',enabled:true}],nextCursor:null});});
 await row('chat:new').waitFor();check(await row('chat:old').count()===0,'Stale search overwrote current query');
 await page.evaluate(()=>window.test.setQuery(''));await row('task:current/chat:chat-9').waitFor();
 check(await row('task:remote/chat:remote-chat').count()===1,'Search reset expanded tree');
 await page.mouse.move(790,750);
 await input.focus();await input.press('ArrowDown');
 await page.waitForFunction(()=>document.querySelector('textarea').getAttribute('aria-activedescendant')===document.querySelector('[data-chat-tree-key="local:a"]').id);
 const browsing=await input.getAttribute('aria-activedescendant');
 await page.evaluate(()=>window.test.setQuery('pages'));await page.waitForFunction(()=>window.test.pending.pages);
 await page.evaluate(()=>window.test.pending.pages.reply({items:[{kind:'chat',id:'chat:page1',chatId:'page1',label:'first page',enabled:true}],nextCursor:'50'}));
 await row('search-more').waitFor();await row('search-more').click();
 await page.waitForFunction(()=>window.test.pending.pages.after==='50');
 await page.evaluate(()=>window.test.pending.pages.fail('模拟分页失败'));await row('search-error').waitFor();
 const searchRetryCount=await page.evaluate(()=>window.test.requests.filter(x=>x.includes('q=pages')).length);
 await row('search-error').click();
 await page.waitForFunction(n=>window.test.requests.filter(x=>x.includes('q=pages')).length===n+1,searchRetryCount);
 await page.evaluate(()=>window.test.pending.pages.reply({items:[{kind:'chat',id:'chat:page2',chatId:'page2',label:'second page',enabled:true}],nextCursor:null}));
 await row('chat:page2').waitFor();check(await row('chat:page1').count()===1,'Pagination replaced previous results');
 check(await row('chat:page2').getAttribute('aria-selected')==='true','Pagination retry lost focus when the error row disappeared');
 await page.evaluate(()=>window.test.setQuery(''));await row('task:current').waitFor();
 await page.waitForFunction(id=>document.querySelector('textarea').getAttribute('aria-activedescendant')===id,browsing,{timeout:2000}).catch(async()=>{
  throw Error('Focus restore '+JSON.stringify({expected:browsing,...await page.evaluate(()=>({active:document.querySelector('textarea').getAttribute('aria-activedescendant'),selected:document.querySelector('[aria-selected="true"]')?.dataset.chatTreeKey,requests:window.test.requests}))}));
 });
 await page.setViewportSize({width:375,height:780});await page.evaluate(()=>window.test.theme('dark'));
 check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Mobile horizontal overflow');
 await page.screenshot({path:'/tmp/weacon-composer-chat-tree-mobile.png'});
 await page.evaluate(()=>window.test.setQuery('pending'));await page.waitForFunction(()=>window.test.pending.pending);
 await page.evaluate(()=>{window.test.holdCurrent=true;window.test.setQuery('');window.test.setSource('different');});
 check(await page.evaluate(()=>window.test.pending.pending.signal.aborted),'Chat switch did not cancel old search');
 await page.waitForFunction(()=>window.test.pending.current);
 await row('agent:a').click();await page.evaluate(()=>window.test.pending.current.reply());
 await row('task:current/chat:chat-0').waitFor();
 check(await row('agent:a').getAttribute('aria-selected')==='true','Late default task load stole user focus');
 check(errors.length===0,errors.join(' | '));
 return {checks:22,requests:await page.evaluate(()=>window.test.requests),screenshot:'/tmp/weacon-composer-chat-tree-mobile.png'};
}`;

new Function(fixture);
try {
  const config = { browser: { browserName: 'chromium', launchOptions: { headless: true } } };
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  const executable = fs.existsSync(cache) ? fs.readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()
    .flatMap((name) => ['chrome-linux64/chrome','chrome-linux/chrome'].map((suffix) => path.join(cache,name,suffix))).find(fs.existsSync) : undefined;
  if (executable) config.browser.launchOptions.executablePath = executable;
  const configFile = path.join(temp,'config.json'), scriptFile = path.join(temp,'check.js');
  fs.writeFileSync(configFile,JSON.stringify(config));fs.writeFileSync(scriptFile,script);
  cli(['open','about:blank',`--config=${configFile}`]);
  const result = cli(['run-code',`--filename=${scriptFile}`]);
  assert.match(result, /"checks":22/);
  console.log(result.split('### Ran Playwright code')[0].trim());
} finally {
  try { cli(['close']); } catch { /* Preserve the original assertion. */ }
  fs.rmSync(temp,{recursive:true,force:true});
}
