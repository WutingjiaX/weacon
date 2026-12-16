// Offline UI verification: real suggestions popover, category tabs and selection callbacks from both panels.
// Run: node bin/agent-composer.browser.mjs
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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-agent-composer-'));
const session = `agent-composer-${process.pid}`;
const cli = args => execFileSync('playwright-cli', [`-s=${session}`, ...args], { cwd: temp, encoding: 'utf8', timeout: 60_000 });
const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const sources = Object.fromEntries(Object.entries({
  tokens: 'theme/tokens.ts', tabs: 'app/components/ComposerCategoryTabs.tsx',
  popover: 'app/components/ComposerSuggestionsPopover.tsx', mentions: 'app/lib/chatMentions.mjs',
})
  .map(([name, file]) => [name, compile(fs.readFileSync(path.join(root, file), 'utf8'))]));
const callbacks = {};
for (const [key, file, name] of [['claude', 'tasks-claude-chat-panel.tsx', 'selectOption'], ['codex', 'tasks-app-server-chat-panel.tsx', 'selectMention']]) {
  const ast = ts.createSourceFile(file, fs.readFileSync(path.join(root, 'app', file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) callbacks[key] = compile(`const callback = ${node.initializer.arguments[0].getText(ast)};`);
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(callbacks[key]);
}
const fixture = `(() => {
 const R=window.React;window.test={mode:'light',provider:'claude'};
 const sources=${JSON.stringify(sources)},callbacks=${JSON.stringify(callbacks)};
 const modules={react:R,'react/jsx-runtime':{jsx:(type,props,key)=>R.createElement(type,{...props,key}),jsxs:(type,props,key)=>R.createElement(type,{...props,key})},antd:window.antd};
 const load=key=>{const exports={};new Function('exports','require',sources[key])(exports,name=>{if(!(name in modules))throw Error(name);return modules[name]});return exports};
 const tokens=load('tokens');modules['@/theme/tokens']=tokens;
 const {ComposerCategoryTabs,nextComposerCategory}=load('tabs');const {agentMentionToken}=load('mentions');
 const {ComposerSuggestionsPopover}=load('popover');
 const items=[{kind:'agent',agentScope:'personal',agentConfigId:7,label:'代码评审',detail:'个人 · 1 个 Skill'},{kind:'agent',agentScope:'team',teamId:10,agentConfigId:7,label:'代码评审',detail:'当前团队 · 2 个 Skill'}];
 const chatCount=30;
 function Demo(){
  const [category,setCategory]=R.useState('skill'),[input,setInput]=R.useState('@'),[selected,setSelected]=R.useState([]),[,redraw]=R.useState(0);
  const [activeChat,setActiveChat]=R.useState(null);
  const list=R.useRef(null);
  R.useEffect(()=>{
   if(category==='chat'&&activeChat!==null)list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:'nearest'});
  },[category,activeChat]);
  window.test.reset=provider=>{window.test.provider=provider;setCategory('skill');setInput('@');setSelected([]);setActiveChat(null)};
  window.test.theme=mode=>{window.test.mode=mode;redraw(x=>x+1)};
  window.test.snapshot=()=>({category,input,selected});
  const replaceTrigger=value=>setInput(x=>x.replace(/@$/,value));
  const bindings={agentMentionToken,replaceTrigger,setSelectedMentions:setSelected,setMentionItems(){},setMenuDismissed(){}};
  const select=new Function(...Object.keys(bindings),callbacks[window.test.provider]+'; return callback;')(...Object.values(bindings));
  const s=tokens.getSemantic(window.test.mode);
  let options=category;
  if(category==='agent') options=items.map(item=>R.createElement('button',{key:item.agentScope,'data-agent-scope':item.agentScope,
   onMouseDown:e=>e.preventDefault(),onClick:()=>select(window.test.provider==='claude'?{type:'mention',mention:item}:item),
   style:{display:'block',width:'100%',textAlign:'left',padding:12,border:0,borderRadius:8,background:s.bgContainer,color:s.textPrimary}},
   R.createElement('strong',null,'Agent　'+item.label),R.createElement('div',{style:{marginTop:6,color:s.textSecondary}},item.detail)));
  if(category==='chat') options=Array.from({length:chatCount},(_,index)=>R.createElement('div',{
   key:index,role:'option','aria-selected':index===activeChat,'data-chat-index':index,
   style:{height:32,lineHeight:'32px',paddingInline:8},
  },'Chat '+(index+1)));
  return R.createElement(window.antd.ConfigProvider,{theme:tokens.getTheme(window.test.mode)},
   R.createElement('main',{style:{maxWidth:900,margin:'min(420px, 72dvh) auto 24px',padding:12,color:s.textPrimary,background:s.bgContainer}},
    R.createElement('div',{style:{position:'relative'}},
     R.createElement(ComposerSuggestionsPopover,{id:'composer-suggestions',ref:list,role:'listbox',mode:window.test.mode,
      tabs:R.createElement(ComposerCategoryTabs,{value:category,onChange:setCategory,mode:window.test.mode}),
     },options),
     R.createElement('textarea',{'aria-label':'消息',value:input,onChange:e=>setInput(e.target.value),onKeyDown:e=>{
      if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setCategory(c=>nextComposerCategory(c,e.key==='ArrowRight'?1:-1))}
      if(e.key==='ArrowUp'&&category==='chat'){e.preventDefault();setActiveChat(chatCount-1)}
     },style:{boxSizing:'border-box',width:'100%',padding:12,borderRadius:8}}))));
 }
 window.ReactDOM.createRoot(document.getElementById('root')).render(R.createElement(Demo));
})()`;
const screenshot = '/tmp/weacon-agent-composer.png';
const script = `async page=>{
 const errors=[];page.on('pageerror',e=>errors.push(e.message));const check=(ok,msg)=>{if(!ok)throw Error(msg)};
 await page.setViewportSize({width:1000,height:600});await page.setContent('<div id="root"></div>');
 for(const file of ${JSON.stringify([
  reactBrowser,
  require.resolve('dayjs/dayjs.min.js'),require.resolve('antd/dist/antd.min.js'),
 ])})await page.addScriptTag({path:file});
 await page.addScriptTag({content:${JSON.stringify(fixture)}});
 await page.getByRole('tab',{name:'Agent',exact:true}).waitFor();
 check(JSON.stringify(await page.getByRole('tab').allTextContents())===JSON.stringify(['Skill','Agent','User','Chat','Task']),'Wrong tab order');
 for(const provider of ['claude','codex']){
  await page.evaluate(p=>window.test.reset(p),provider);
  const input=page.getByRole('textbox',{name:'消息'});await input.focus();await input.press('ArrowRight');
  await page.waitForFunction(()=>window.test.snapshot().category==='agent');
  check(await page.getByRole('tab',{name:'Agent',exact:true}).getAttribute('aria-selected')==='true','Agent not keyboard selected');
  await input.press('ArrowRight');await page.waitForFunction(()=>window.test.snapshot().category==='user');
  await input.press('ArrowRight');await page.waitForFunction(()=>window.test.snapshot().category==='chat');
  await input.press('ArrowLeft');await page.waitForFunction(()=>window.test.snapshot().category==='user');
  await input.press('ArrowLeft');await page.waitForFunction(()=>window.test.snapshot().category==='agent');
  await page.getByRole('tab',{name:'Skill',exact:true}).click();await page.getByRole('tab',{name:'Agent',exact:true}).click();
  check(await input.evaluate(el=>el===document.activeElement),'Switching tab stole composer focus');
  await page.locator('[data-agent-scope="personal"]').click();
  await page.waitForFunction(()=>window.test.snapshot().input==='@agent:personal:7 ');
  await input.fill('@agent:personal:7 @');await page.locator('[data-agent-scope="team"]').click();
  await page.waitForFunction(()=>window.test.snapshot().selected.length===2);
  check((await input.inputValue())==='@agent:personal:7 @agent:team:10:7 ','Wrong Agent token');
  check(await input.evaluate(el=>el===document.activeElement),'Selecting Agent stole composer focus');
 }
 await page.getByRole('tab',{name:'Chat',exact:true}).click();const input=page.getByRole('textbox',{name:'消息'});
 const list=page.locator('#composer-suggestions');
 const measure=()=>list.evaluate(element=>{
  const popup=element.parentElement;
  const box=popup.getBoundingClientRect();
  const header=popup.querySelector('[role="tablist"]').getBoundingClientRect();
  const body=element.getBoundingClientRect();
  const x=body.left+body.width/2;
  const rowAboveBody=Array.from({length:Math.floor(body.top-box.top)},(_,index)=>Math.floor(box.top)+index)
   .some(y=>y>=box.top&&document.elementFromPoint(x,y)?.closest('[data-chat-index]'));
  return {height:box.height,headerTop:header.top,headerBottom:header.bottom,bodyTop:body.top,bodyBottom:body.bottom,
   scrollTop:element.scrollTop,bodyOverflows:element.scrollHeight>element.clientHeight,
   popupOverflows:popup.scrollHeight>popup.clientHeight,rowAboveBody};
 });
 const initial=await measure();
 check(initial.height>280&&initial.height<=360,'Desktop popover height is outside its expected range');
 check(initial.bodyOverflows&&!initial.popupOverflows&&initial.bodyTop>=initial.headerBottom,'The scroll area extends outside the list below the tabs');
 await list.hover();await page.mouse.wheel(0,137);
 await page.waitForFunction(()=>document.getElementById('composer-suggestions').scrollTop>0);
 const scrolled=await measure();
 check(scrolled.headerTop===initial.headerTop&&scrolled.headerBottom===initial.headerBottom&&!scrolled.rowAboveBody,
  'Wheel scrolling exposed list rows around the tabs: '+JSON.stringify({initial,scrolled}));
 await input.press('ArrowUp');
 const lastRow=page.getByRole('option',{name:'Chat 30',exact:true});
 await page.waitForFunction(()=>document.querySelector('[data-chat-index="29"]').getAttribute('aria-selected')==='true');
 const lastRowBox=await lastRow.boundingBox();
 const keyboard=await measure();
 check(lastRowBox&&keyboard.scrollTop>scrolled.scrollTop&&lastRowBox.y>=keyboard.bodyTop&&lastRowBox.y+lastRowBox.height<=keyboard.bodyBottom&&keyboard.headerTop===initial.headerTop,
  'Keyboard scrolling did not keep the selected row below the fixed tabs: '+JSON.stringify({keyboard,lastRowBox}));
 await page.evaluate(()=>window.test.theme('dark'));await page.setViewportSize({width:375,height:440});
 const small=await measure();
 check(small.height<=264&&small.headerTop>=0&&small.bodyTop>=small.headerBottom&&!small.rowAboveBody,'Short viewport exposed rows around the tabs or clipped the popover');
 check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Mobile tab overflow');
 await input.press('ArrowRight');await page.waitForFunction(()=>window.test.snapshot().category==='devbox');
 await input.press('ArrowRight');await page.waitForFunction(()=>window.test.snapshot().category==='skill');
 await input.press('ArrowLeft');await page.waitForFunction(()=>window.test.snapshot().category==='devbox');
 await input.press('ArrowLeft');await page.waitForFunction(()=>window.test.snapshot().category==='chat');
 await page.getByRole('tab',{name:'Agent',exact:true}).click();
 await page.screenshot({path:${JSON.stringify(screenshot)}});check(errors.length===0,errors.join(' | '));
 return {checks:13,providers:['claude','codex'],screenshot:${JSON.stringify(screenshot)}};
}`;
try {
  const config={browser:{browserName:'chromium',launchOptions:{headless:true}}};
  const cache=path.join(os.homedir(),'.cache','ms-playwright');
  const executable=fs.existsSync(cache)?fs.readdirSync(cache).filter(name=>/^chromium-\d+$/.test(name)).sort().reverse()
    .flatMap(name=>['chrome-linux64/chrome','chrome-linux/chrome'].map(suffix=>path.join(cache,name,suffix))).find(fs.existsSync):undefined;
  if(executable)config.browser.launchOptions.executablePath=executable;
  fs.writeFileSync(path.join(temp,'config.json'),JSON.stringify(config));fs.writeFileSync(path.join(temp,'check.js'),script);
  cli(['open','about:blank',`--config=${path.join(temp,'config.json')}`]);
  const result=cli(['run-code',`--filename=${path.join(temp,'check.js')}`]);assert.match(result,/"checks":13/);
  console.log(result.split('### Ran Playwright code')[0].trim());
} finally {try{cli(['close'])}catch{} fs.rmSync(temp,{recursive:true,force:true})}
