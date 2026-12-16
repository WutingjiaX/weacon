// Offline browser checks with the real React, antd, tokens and composer controls.
// Run: node bin/claude-effort-selector.browser.mjs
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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-claude-effort-'));
const session = `claude-effort-${process.pid}`;
const cli = (args) => execFileSync('playwright-cli', [`-s=${session}`, ...args], { encoding: 'utf8', timeout: 60_000, cwd: temp });
const screenshot = '/tmp/weacon-claude-effort-selector.png';
const sources = Object.fromEntries(Object.entries({
  tokens: 'theme/tokens.ts', hook: 'app/use-claude-effort.ts', selector: 'app/tasks-claude-effort-selector.tsx',
  trigger:'app/components/ChatComposerSelectorButton.tsx',codexOptions:'app/tasks-codex-model-options.ts',codex:'app/tasks-codex-model-effort-selector.tsx',tag: 'app/components/BusinessTag.tsx', frame: 'app/components/ChatComposerFrame.tsx', send: 'app/components/ChatRunningActionButton.tsx',
}).map(([key, file]) => [key, ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
}).outputText]));

const fixture = `(() => {
 const R=window.React; const sources=${JSON.stringify(sources)};
 window.test={mode:'light',requests:[],errors:[],successes:[]};
 const modules={'react':R,'antd':window.antd,'@ant-design/icons':window.icons,
 '@/theme/ThemeProvider':{useTheme:()=>({mode:window.test.mode})},'./lib/basePath':{withBase:p=>p},
 './ChatComposerFrame.module.css':{__esModule:true,default:{surface:'surface'}}};
 const load=key=>{const exports={};new Function('exports','require',sources[key])(exports,name=>{if(!(name in modules))throw Error('missing '+name);return modules[name]});return exports};
 const tokens=load('tokens');modules['@/theme/tokens']=tokens;
 const themeStyles=document.createElement('style');
 themeStyles.textContent=tokens.buildCssVariables();
 document.head.appendChild(themeStyles);
 modules['./components/BusinessTag']=load('tag');modules['./BusinessTag']=modules['./components/BusinessTag'];
 modules['./components/ChatComposerSelectorButton']=load('trigger');modules['./tasks-codex-model-options']=load('codexOptions');const {CodexModelEffortSelector}=load('codex');const {useClaudeEffort}=load('hook');const {ClaudeEffortSelector}=load('selector');
 const {ChatComposerFrame}=load('frame');const {ChatSendButton}=load('send');
 window.fetch=(url,init)=>new Promise(resolve=>{window.test.requests.push({url,body:JSON.parse(init.body)});
 window.test.release=ok=>resolve({ok,json:async()=>({ok,error:ok?undefined:'模拟保存失败',result:{effort:JSON.parse(init.body).args.effort}})})});
 function Demo(){
 const [chat,setChat]=R.useState('chat-a');const [request,setRequest]=R.useState(0);const [,redraw]=R.useState(0);
 const value=useClaudeEffort(chat,'.');
 window.test.value=value;window.test.switchChat=setChat;window.test.open=()=>setRequest(x=>x+1);
 window.test.theme=mode=>{window.test.mode=mode;document.documentElement.dataset.theme=mode;redraw(x=>x+1);window.test.renderCodex();document.body.style.background=tokens.getSemantic(mode).bgBase};
 window.test.snapshot=()=>({effort:value.effort,efforts:value.efforts,saving:value.saving,revision:value.context.revision});
 R.useEffect(()=>{value.hydrate({currentEffort:'default',efforts:['low','medium','high']},value.context.revision)},[value.context]);
 const semantic=tokens.getSemantic(window.test.mode);
 return R.createElement(window.antd.ConfigProvider,{theme:window.test.mode==='dark'?tokens.darkTheme:tokens.lightTheme},
 R.createElement('div',{className:'weacon-chat-input-area',style:{padding:12,background:semantic.bgContainer,color:semantic.textPrimary}},
 R.createElement(ChatComposerFrame,{collaboration:false},
 R.createElement(window.antd.Input.TextArea,{className:'weacon-chat-composer',variant:'borderless',defaultValue:'Claude 推理强度选择器',autoSize:{minRows:3}}),
 R.createElement('div',{style:{display:'flex',alignItems:'flex-end',justifyContent:'space-between',gap:8,padding:'0 8px 8px'}},
 R.createElement('div',{style:{flex:1,minWidth:0,color:semantic.textSecondary,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}},'＋  sample-app / packages / devbox'),
 R.createElement('div',{className:'weacon-chat-model weacon-chat-composer-model'},R.createElement(ClaudeEffortSelector,{key:chat,effort:value.effort,efforts:value.efforts,saving:value.saving,disabled:false,ready:true,request,onSelect:value.save})),
 R.createElement(ChatSendButton,{disabled:value.saving,expanded:false,onSend:()=>{}})))));
 }
 function CodexReference(){
  const semantic=tokens.getSemantic(window.test.mode);
  const selector=R.createElement(CodexModelEffortSelector,{chatId:'reference',cwdPath:'.',models:[{model:'gpt-6.1',supportedReasoningEfforts:[{reasoningEffort:'high'}]}],settings:{model:'gpt-6.1',effort:'high'},disabled:false,running:false,request:{sequence:0},onSavingChange(){},onSaved(){}});
  const toolbar=R.createElement('div',{style:{display:'flex',alignItems:'flex-end',gap:8,padding:'0 8px 8px'}},
   R.createElement('div',{style:{flex:1,color:semantic.textSecondary}},'＋  sample-app / packages / devbox'),
   R.createElement('div',{className:'weacon-chat-model weacon-chat-composer-model'},selector),
   R.createElement(ChatSendButton,{disabled:false,expanded:false,onSend(){}}));
  const frame=R.createElement(ChatComposerFrame,{collaboration:Boolean(window.test.collaboration)},R.createElement(window.antd.Input.TextArea,{className:'weacon-chat-composer',variant:'borderless',defaultValue:'Codex 模型选择器（对照）',autoSize:{minRows:3}}),toolbar);
  return R.createElement(window.antd.ConfigProvider,{theme:tokens.getTheme(window.test.mode)},R.createElement(window.antd.App,null,R.createElement('div',{className:'weacon-chat-input-area',style:{padding:12,background:semantic.bgContainer,color:semantic.textPrimary}},frame)));
 }
 const codexRoot=window.ReactDOM.createRoot(document.getElementById('codex'));
 window.test.renderCodex=()=>codexRoot.render(R.createElement(CodexReference));window.test.renderCodex();
 window.ReactDOM.createRoot(document.getElementById('root')).render(R.createElement(window.antd.App,null,R.createElement(Demo)));
})()`;

const script = `async page => {
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.setViewportSize({width:900,height:560});
 await page.setContent('<main style="max-width:650px;margin:48px auto;padding:12px"><div id="root"></div><div id="codex" style="margin-top:32px"></div></main>');
 for(const file of ${JSON.stringify([
  reactBrowser,
  require.resolve('dayjs/dayjs.min.js'), require.resolve('antd/dist/antd.min.js'),
  require.resolve('@ant-design/icons/package.json').replace('/package.json', '/dist/index.umd.min.js'),
 ])})await page.addScriptTag({path:file});
 await page.addStyleTag({content:${JSON.stringify(fs.readFileSync(path.join(root, 'app/chat-mobile.css'), 'utf8') + '\n' + fs.readFileSync(path.join(root, 'app/components/ChatComposerFrame.module.css'), 'utf8').replace(/:global\(([^)]+)\)/g, '$1'))}});
 await page.addScriptTag({content:${JSON.stringify(fixture)}});
 const button=page.getByRole('button',{name:'Claude 推理强度'});
 await button.waitFor({timeout:5000}).catch(error=>{throw Error(errors.join(' | ')||error.message)});await page.waitForFunction(()=>window.test.snapshot().efforts.length===3);
 async function choose(effort){await button.click();await page.locator('.ant-dropdown-menu-item').filter({hasText:effort==='default'?'默认（跟随 Claude）':new RegExp('^'+effort+'$')}).click()}
 const stale=await page.evaluate(()=>window.test.value.context.revision);
 await choose('high');await page.waitForFunction(()=>window.test.snapshot().saving);
 if(!await page.locator('#root').getByRole('button',{name:'发送',exact:true}).isDisabled())throw Error('Send allowed during save');
 await page.evaluate(()=>window.test.value.hydrate({currentEffort:'low',efforts:['low']},window.test.value.context.revision));
 if((await page.evaluate(()=>window.test.snapshot())).effort!=='default')throw Error('Hydrate applied during save');
 await page.evaluate(()=>window.test.release(true));await page.waitForFunction(()=>window.test.snapshot().effort==='high'&&!window.test.snapshot().saving);
 await page.evaluate(revision=>window.test.value.hydrate({currentEffort:'low',efforts:['low']},revision),stale);
 if((await page.evaluate(()=>window.test.snapshot())).effort!=='high')throw Error('Late hydrate overwrote save');
 await choose('low');await page.waitForFunction(()=>window.test.snapshot().saving);await page.evaluate(()=>window.test.release(false));
 await page.waitForFunction(()=>!window.test.snapshot().saving);
 if((await page.evaluate(()=>window.test.snapshot())).effort!=='high')throw Error('Failed save changed label');
 await choose('medium');await page.waitForFunction(()=>window.test.snapshot().saving);
 await page.evaluate(()=>window.test.switchChat('chat-b'));await page.waitForFunction(()=>window.test.snapshot().effort==='default'&&window.test.snapshot().efforts.length===3);
 await page.evaluate(()=>window.test.release(true));
 if((await page.evaluate(()=>window.test.snapshot())).effort!=='default')throw Error('Old Chat save changed new Chat');
 await page.evaluate(()=>window.test.value.hydrate({currentEffort:'high',efforts:[]},window.test.value.context.revision));
 await choose('default');await page.waitForFunction(()=>window.test.snapshot().saving);await page.evaluate(()=>window.test.release(true));
 await page.waitForFunction(()=>window.test.snapshot().effort==='default'&&!window.test.snapshot().saving);
 if(!await button.isDisabled())throw Error('Unsupported Agent selector enabled');
 await page.evaluate(()=>window.test.value.hydrate({currentEffort:'high',efforts:['low','medium','high']},window.test.value.context.revision));
 await button.click();await page.locator('.ant-dropdown-menu').waitFor();
 await page.addStyleTag({content:'.ant-message,.ant-tooltip{display:none!important}'});await page.waitForTimeout(250);
 const reference=page.getByRole('button',{name:'Codex 模型与推理强度'});
 const metrics=async locator=>locator.evaluate(node=>{const tag=node.querySelector('.ant-tag'),style=getComputedStyle(node),text=getComputedStyle(tag),box=node.getBoundingClientRect(),send=node.closest('.weacon-chat-input-area').querySelector('button[aria-label="发送"]').getBoundingClientRect();return {height:box.height,center:Math.abs(box.y+box.height/2-send.y-send.height/2),background:style.backgroundColor,border:style.borderColor,radius:style.borderRadius,shadow:style.boxShadow,fontSize:text.fontSize,lineHeight:text.lineHeight,padding:style.padding}});
 function grayChannels(style, label) {
   const colors = Array.from(style.matchAll(/rgba?\\((\\d+), (\\d+), (\\d+)/g));
   if (!colors.length || colors.some(([,r,g,b]) => r !== g || r !== b)) {
     throw Error(label + ' must use neutral gray: ' + style);
   }
   return Number(colors[0][1]);
 }
 await button.click();
 const comparisons=[];
 for(const mode of ['light','dark']){
   await page.evaluate(mode=>window.test.theme(mode),mode);
   for(const state of ['normal','hover','focus','open']){
     const values=[];
     for(const target of [button,reference]){
       await page.mouse.move(0,0);await page.evaluate(()=>document.activeElement?.blur());
       if(state==='hover')await target.hover();
       if(state==='focus')await target.focus();
       if(state==='open')await target.click();
       await page.waitForTimeout(180);values.push(await metrics(target));
       if(state==='open')await target.click();
     }
     if(JSON.stringify(values[0])!==JSON.stringify(values[1]))throw Error('Selector style mismatch '+mode+' '+state+' '+JSON.stringify(values));
     if(values[0].height!==24||values[0].center>0.5)throw Error('Selector is not centered at 24px');
     grayChannels(values[0].background, mode + ' selector ' + state + ' background');
     grayChannels(values[0].border, mode + ' selector ' + state + ' border');
     if (state === 'focus') grayChannels(values[0].shadow, mode + ' selector focus ring');
     comparisons.push({mode,state,...values[0]});
   }

   const codex = page.locator('#codex');
   const frame = codex.locator('.surface');
   const input = frame.locator('textarea.weacon-chat-composer:visible');
   const send = codex.getByRole('button',{name:'发送',exact:true});
   const waitForFrameStyles = () => frame.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
   for (const collaboration of [false, true]) {
     await page.evaluate(collaboration => {
       window.test.collaboration = collaboration;
       window.test.renderCodex();
     }, collaboration);
     await page.evaluate(() => document.activeElement?.blur());
     if (collaboration) {
       await page.waitForFunction(() => getComputedStyle(document.querySelector('#codex .surface').parentElement).backgroundImage !== 'none');
       grayChannels(await frame.evaluate(node => getComputedStyle(node.parentElement).backgroundImage), mode + ' collaboration frame');
     }
     await waitForFrameStyles();
     const border = await frame.evaluate(node => getComputedStyle(node).borderColor);
     await input.focus();
     await waitForFrameStyles();
     const focused = await frame.evaluate(node => {
       const { borderColor, boxShadow } = getComputedStyle(node);
       return { borderColor, boxShadow };
     });
     if (focused.borderColor === border || focused.borderColor.startsWith('rgba')) throw Error(mode + ' composer focus border is missing');
     grayChannels(focused.borderColor, mode + ' composer border');
     grayChannels(focused.boxShadow, mode + ' composer focus ring');
   }
   await page.evaluate(() => {
     window.test.collaboration = false;
     window.test.renderCodex();
   });
   const { background, foreground } = await send.evaluate(node => {
     const { backgroundColor, color } = getComputedStyle(node);
     return { background: backgroundColor, foreground: color };
   });
   const sendBackground = grayChannels(background, mode + ' send button background');
   const sendForeground = grayChannels(foreground, mode + ' send button icon');
   if ((mode === 'light' ? sendForeground - sendBackground : sendBackground - sendForeground) < 150) {
     throw Error(mode + ' send button has the wrong contrast');
   }
 }
 await page.evaluate(()=>window.test.theme('light'));await page.mouse.click(8,8);await page.evaluate(()=>document.activeElement?.blur());
 await page.waitForTimeout(250);
 await page.screenshot({path:${JSON.stringify(screenshot)}});
 await button.hover();await page.waitForTimeout(180);await page.screenshot({path:'/tmp/weacon-claude-effort-selector-hover.png'});
 await button.click();await page.locator('.ant-dropdown-menu:visible').waitFor();await page.waitForTimeout(250);
 await page.screenshot({path:'/tmp/weacon-claude-effort-selector-open.png'});await page.mouse.click(8,8);
 await page.evaluate(()=>window.test.theme('dark'));await page.setViewportSize({width:375,height:620});
 await page.addStyleTag({content:'#codex{display:none}main{margin:24px auto!important;padding:0!important}'});
 await page.mouse.move(0,0);await page.evaluate(()=>document.activeElement?.blur());await page.waitForTimeout(250);
 await page.screenshot({path:'/tmp/weacon-claude-effort-selector-dark-mobile.png'});
 const boxes=await button.boundingBox();const send=await page.locator('#root').getByRole('button',{name:'发送',exact:true}).boundingBox();
 if(boxes.x+boxes.width>send.x||send.x+send.width>375)throw Error('Mobile toolbar overflow');
 return {checks:9,comparisons,requests:await page.evaluate(()=>window.test.requests),screenshot:${JSON.stringify(screenshot)}};
}`;

new Function(fixture);
try {
  const config = { browser: { browserName: 'chromium', launchOptions: { headless: true } } };
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  const executable = fs.existsSync(cache) ? fs.readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()
    .flatMap((name) => ['chrome-linux64/chrome', 'chrome-linux/chrome'].map((suffix) => path.join(cache, name, suffix))).find(fs.existsSync) : undefined;
  if (executable) config.browser.launchOptions.executablePath = executable;
  const configFile = path.join(temp, 'config.json');
  const scriptFile = path.join(temp, 'check.js');
  fs.writeFileSync(configFile, JSON.stringify(config));
  fs.writeFileSync(scriptFile, script);
  cli(['open', 'about:blank', `--config=${configFile}`]);
  const result = cli(['run-code', `--filename=${scriptFile}`]);
  assert.match(result, /"checks":9/);
  console.log(result.split('### Ran Playwright code')[0].trim());
} finally {
  try { cli(['close']); } catch { /* Preserve original assertion. */ }
  fs.rmSync(temp, { recursive: true, force: true });
}
