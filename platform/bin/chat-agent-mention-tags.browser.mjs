// Offline browser coverage with the real editor, React/antd, draft hook and theme tokens.
// Run: node bin/chat-agent-mention-tags.browser.mjs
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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-mention-tags-'));
const session = `mention-tags-${process.pid}`;
const cli = (args) => execFileSync('playwright-cli', [`-s=${session}`, '--raw', ...args], { encoding: 'utf8', timeout: 60_000, cwd: temp });
const output = path.resolve(root, '../output/agent-mention-design');
fs.mkdirSync(output, { recursive: true });

// Small CommonJS fixture packer: resolves the exact installed CodeMirror dependencies without a dev server or network.
const packed = {}, dependencies = {};
function pack(file) {
  if (file in packed) return file;
  packed[file] = '';
  if (file.endsWith('.css')) {
    packed[file] = `module.exports=${JSON.stringify(Object.fromEntries([...fs.readFileSync(file, 'utf8').matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => [m[1], m[1]])))};`;
  } else {
    const code = /\.(tsx?|mjs)$/.test(file) ? ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
    }).outputText : fs.readFileSync(file, 'utf8');
    packed[file] = code;
    dependencies[file] = {};
    for (const [, name] of code.matchAll(/require\(["']([^"']+)["']\)/g)) {
      if (['react', 'antd', '@ant-design/icons', '@/theme/ThemeProvider'].includes(name)) continue;
      const local = name.startsWith('@/') ? path.join(root, name.slice(2)) : name.startsWith('.') ? path.resolve(path.dirname(file), name) : null;
      const resolved = local ? [local, ...['.ts','.tsx','.js','.mjs'].map(ext=>local+ext)].find(file=>fs.existsSync(file)&&fs.statSync(file).isFile()) : createRequire(file).resolve(name);
      if (!resolved) throw Error('Missing fixture dependency: '+name+' from '+file);
      dependencies[file][name] = pack(resolved);
    }
  }
  return file;
}
const input = pack(path.join(root, 'app/components/ChatComposerInput.tsx'));
const message = pack(path.join(root, 'app/components/ChatAgentMention.tsx'));
const draft = pack(path.join(root, 'app/tasks-chat-composer-state.ts'));
const tokens = pack(path.join(root, 'theme/tokens.ts'));
const targets = pack(path.join(root, 'app/components/ComposerDevboxTree.tsx'));
const targetPrompt = pack(path.join(root, 'app/lib/chatDevboxTarget.mjs'));
const sessionPrompt = pack(path.join(root, 'app/lib/chatSessionPrompt.ts'));
const completion = pack(path.join(root, 'app/lib/composerCompletion.mjs'));
const targetDraft = pack(path.join(root, 'app/lib/composerDevboxTarget.ts'));
const fixture = `(() => {
 const R=window.React;window.test={mode:'dark',sent:[],keys:[],expanded:false};
 window.process={env:{NEXT_PUBLIC_BASE_PATH:'/weacon'}};
 const sources=${JSON.stringify(packed)},deps=${JSON.stringify(dependencies)},cache={};
 const external={'react':R,'antd':window.antd,'@ant-design/icons':window.icons,'@/theme/ThemeProvider':{useTheme:()=>({mode:window.test.mode})}};
 function load(id){if(cache[id])return cache[id].exports;const module={exports:{}};cache[id]=module;new Function('module','exports','require',sources[id])(module,module.exports,name=>name in external?external[name]:load(deps[id][name]));return module.exports}
 const {ChatComposerInput}=load(${JSON.stringify(input)}),{ChatAgentMentionText}=load(${JSON.stringify(message)}),{useChatComposerDraft,insertComposerIndent}=load(${JSON.stringify(draft)}),{getSemantic,getTheme}=load(${JSON.stringify(tokens)});
 const {ComposerDevboxTree}=load(${JSON.stringify(targets)});
 const {buildDevboxTargetPrompt,buildDevboxTargetsPrompt}=load(${JSON.stringify(targetPrompt)});
 const {parseChatSessionPrompt}=load(${JSON.stringify(sessionPrompt)});
 const {composerTrigger}=load(${JSON.stringify(completion)});
 const {insertDevboxTarget,restoreDevboxTargetDraft}=load(${JSON.stringify(targetDraft)});
 document.body.style.background=getSemantic('dark').bgBase;
 const personal={kind:'agent',agentScope:'personal',agentConfigId:42,token:'@agent:personal:42',label:'e2eloop 端到端验收 Agent'};
 const team={kind:'agent',agentScope:'team',teamId:9,agentConfigId:42,token:'@agent:team:9:42',label:'同名团队 Agent'};
 window.test.personal=personal;window.test.team=team;
 function Demo(){
 const [messageText,setMessageText]=R.useState('@'+personal.label+' 这个能做啥');window.test.message=setMessageText;const [chatId,setChatId]=R.useState('fixture-chat');const value=useChatComposerDraft('fixture-task',chatId);const ref=R.useRef(null);window.test.switchChat=setChatId;const [expanded,setExpanded]=R.useState(false);const [disabled,setDisabled]=R.useState(false);const [,redraw]=R.useState(0);
 const [query,setQuery]=R.useState(null);
 const treeRef=R.useRef(null);
 const userPrompt=parseChatSessionPrompt(messageText);
 window.test.openTargets=setQuery;
 const targetMessage=(text,mention)=>buildDevboxTargetPrompt(text,{...mention,devboxName:'预发机',taskName:'支付重构'},
   {messageId:'c205bef7-a437-4a6e-8eb7-0b90f9592321',createRequestId:'c7cb4b4a-eaad-4608-94db-8720d5e07aca'}).prompt;
 window.test.reloadTargetHistory=mention=>setMessageText(targetMessage(mention.token,mention));
 window.test.reloadMultiTargetHistory=()=>{
   const targets=value.selectedMentions.map((target,index)=>({...target,devboxName:'预发机',taskName:target.label.split(' / ')[1],
     createRequestId:'c7cb4b4a-eaad-4608-94db-8720d5e07ac'+index}));
   const {prompt}=buildDevboxTargetsPrompt(value.input,targets,'multi-target-history');
   setMessageText(prompt);
   return restoreDevboxTargetDraft(prompt);
 };
 window.test.recallMixedTarget=mention=>{
   const prompt=targetMessage('@chat:historical '+mention.token,mention);
   const native='<weacon-chat-session chat-id="historical">/tmp/session.jsonl</weacon-chat-session>\\n\\n'+prompt.replace('@chat:historical','');
   return restoreDevboxTargetDraft(native);
 };
 window.test.ref=ref;window.test.draft=value;window.test.expand=setExpanded;window.test.disable=setDisabled;window.test.expanded=expanded;
 window.test.set=(text,mentions)=>{value.setInput(text);value.setSelectedMentions(mentions)};
 window.test.theme=mode=>{window.test.mode=mode;redraw(x=>x+1);document.body.style.background=getSemantic(mode).bgBase};
 window.test.snapshot=()=>({text:value.input,mentions:value.selectedMentions,selection:ref.current?[ref.current.nativeElement.selectionStart,ref.current.nativeElement.selectionEnd]:null});
 window.test.caret=(start,end=start)=>{ref.current.focus();ref.current.nativeElement.setSelectionRange(start,end)};
 const s=getSemantic(window.test.mode);
 return R.createElement(window.antd.ConfigProvider,{theme:getTheme(window.test.mode)},
 R.createElement('div',{style:{maxWidth:900,margin:'60px auto',padding:20,color:s.textPrimary,fontSize:14}},
 R.createElement('h2',null,'Agent 行内引用'),
 R.createElement('div',{id:'message',style:{background:s.bgUserBubble,color:s.textPrimary,borderRadius:12,padding:16,margin:'24px 0 150px',maxWidth:'100%',marginLeft:'auto',width:'fit-content'}},R.createElement(ChatAgentMentionText,{text:userPrompt.text,mentions:userPrompt.devboxTarget?.mentions??[personal]})),
 R.createElement('div',{id:'frame',style:{position:'relative',background:s.bgContainer,border:'1px solid '+s.border,borderRadius:12}},
 query!==null&&R.createElement('div',{id:'devbox-options',role:'listbox'},R.createElement(ComposerDevboxTree,{ref:treeRef,chatId,query,onSelect:mention=>{
   const trigger=composerTrigger(value.input,ref.current.nativeElement.selectionStart);
   const next=insertDevboxTarget(value.input,trigger,mention,value.selectedMentions);
   value.setInput(next.text);value.setSelectedMentions(next.mentions);setQuery(null);
   requestAnimationFrame(()=>window.test.caret(next.caret));
 }})),
 R.createElement(ChatComposerInput,{ref,key:chatId,value:value.input,mentions:value.selectedMentions,expanded,onExpandedChange:setExpanded,disabled,
 onRestoreMentions:restored=>value.setSelectedMentions(current=>[...current,...restored.filter(x=>!current.some(y=>x.token===y.token))]),
 onChange:e=>value.setInput(e.target.value),onKeyDown:e=>{window.test.keys.push({key:e.key,composing:e.nativeEvent.isComposing});if(e.nativeEvent.isComposing||treeRef.current?.handleKeyDown(e))return;if(e.key==='Enter'&&!expanded&&!e.shiftKey){e.preventDefault();window.test.sent.push(window.test.snapshot());value.setInput('');value.setSelectedMentions([])}insertComposerIndent({event:e,setInput:value.setInput,textareaRef:ref})},
 onPaste:e=>{window.test.pasted=e.clipboardData.getData('text/plain')},placeholder:'输入消息，@ 选择 Agent'}),
 R.createElement('div',{style:{padding:'8px 12px',color:s.textSecondary}},'＋　.'))));
 }
 window.ReactDOM.createRoot(document.getElementById('root')).render(R.createElement(R.StrictMode,null,R.createElement(Demo)));
})()`;

const script = `async page => {
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('http://weacon.test/**',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'}));
 const targetRequests=[];
 const devbox={devboxId:'staging-02',name:'预发机',status:'online'};
 const task={taskId:'payments-task',name:'支付重构'};
 await page.route('http://weacon.test/weacon/api/tasks/chat/**/mentions?*',route=>{
   const query=route.request().url().split('?')[1]||'';
   if(!query.split('&').includes('scope=devbox-targets'))throw Error('Wrong mention query scope');
   const devboxId=/(?:^|&)devboxId=([^&]+)/.exec(query)?.[1]||null;
   targetRequests.push(devboxId);
   const items=devboxId?[task,{taskId:'billing-task',name:'账单核对'}]:[devbox];
   return route.fulfill({json:{ok:true,items,nextCursor:null}});
 });
 await page.goto('http://weacon.test/');await page.setViewportSize({width:1100,height:650});
 for(const file of ${JSON.stringify([
  reactBrowser,
  require.resolve('dayjs/dayjs.min.js'),require.resolve('antd/dist/antd.min.js'),require.resolve('@ant-design/icons/package.json').replace('/package.json','/dist/index.umd.min.js'),
 ])})await page.addScriptTag({path:file});
 await page.addStyleTag({content:${JSON.stringify(fs.readFileSync(path.join(root, 'app/components/ChatAgentMention.module.css'), 'utf8').replace(/:global\(([^)]+)\)/g, '$1') + '\n' + fs.readFileSync(path.join(root, 'app/chat-mobile.css'), 'utf8'))}});
 await page.addScriptTag({content:${JSON.stringify(fixture)}});
 await page.waitForFunction(()=>window.test.draft?.hydrated).catch(e=>{throw Error(errors.join(' | ')||e.message)});
 const state=()=>page.evaluate(()=>window.test.snapshot());const editor=page.locator('.cm-content');const tags=page.locator('#frame [data-agent-mention]');
 const set=async(text,mentions)=>{await page.evaluate(({text,mentions})=>window.test.set(text,mentions),{text,mentions});await page.waitForFunction(text=>window.test.snapshot().text===text&&window.test.ref.current?.nativeElement.value===text,text);};
 const p=await page.evaluate(()=>window.test.personal),t=await page.evaluate(()=>window.test.team);
 let checks=0;const check=(ok,message)=>{if(!ok)throw Error(message);checks++};
 const caret=async(start,end=start)=>page.evaluate(({start,end})=>window.test.caret(start,end),{start,end});
 await page.locator('textarea.weacon-chat-composer').fill('普通输入');
 await set(p.token+' 请验收',[p]);await editor.waitFor();check(await tags.count()===1,'selected Agent has no tag');
 await caret(p.token.length);await page.keyboard.press('ArrowLeft');check((await state()).selection[0]===0,'left arrow entered token');
 await page.keyboard.press('ArrowRight');check((await state()).selection[0]===p.token.length,'right arrow entered token');
 await page.keyboard.press('Backspace');check((await state()).text===' 请验收','backspace split token');
 await page.waitForFunction(()=>window.test.snapshot().mentions.length===0);
 await page.keyboard.press('Control+z');await page.waitForFunction(()=>window.test.snapshot().mentions.length===1);check((await state()).text===p.token+' 请验收','undo did not restore token');check(await tags.count()===1,'undo did not restore tag');
 await page.keyboard.press('Control+y');await page.waitForFunction(()=>window.test.snapshot().mentions.length===0);
 await caret(0);await page.keyboard.insertText(p.token+' ');await page.waitForFunction(token=>window.test.snapshot().text===token+'  请验收',p.token);check((await state()).mentions.length===0&&await tags.count()===0,'literal pasted token revived metadata');await page.keyboard.press('Control+z');await page.keyboard.press('Control+y');check((await state()).mentions.length===0&&await tags.count()===0,'redo promoted a literal token to a reference: '+JSON.stringify(await state())+' tags:'+await tags.count());
 await set(p.token+' 请验收',[p]);await caret(p.token.length);await page.keyboard.insertText('Hello');check((await state()).text===p.token+' Hello 请验收'&&(await state()).mentions.length===1,'typing at boundary lost identity');
 await set(p.token+' text',[p]);await caret(p.token.length+1);await page.keyboard.press('Backspace');check((await state()).mentions.length===1&&await tags.count()===1,'removing separator lost identity');
 await set(p.token+' 和 '+p.token+' 继续',[p]);await tags.nth(1).getByRole('button').click();check((await state()).text===p.token+' 和  继续','remove deleted wrong repeated token');
 await set(p.token+' 和 '+t.token+' 继续',[p,t]);await caret(0);await page.keyboard.press('Delete');check((await state()).text===' 和 '+t.token+' 继续','forward delete split token');
 await set(p.token+' 请验收',[p]);await caret(p.token.length+1);await page.keyboard.insertText('中文');check((await state()).text===p.token+' 中文请验收','Chinese text changed reference: '+JSON.stringify(await state()));
 await caret(0,p.token.length);const copiedTag=await editor.evaluate(node=>{const data=new DataTransfer();node.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,bubbles:true,cancelable:true}));return data.getData('text/plain')});check(copiedTag==='@'+p.label,'copy exposed internal identity');
 await caret((await state()).text.length);await editor.evaluate(node=>{const data=new DataTransfer();data.setData('text/plain','粘贴');node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))});check((await state()).text.endsWith('粘贴'),'plain paste failed');check(await page.evaluate(()=>window.test.pasted==='粘贴'),'paste bridge lost clipboard data');
 const ime=await page.context().newCDPSession(page);
 await page.evaluate(()=>{const node=document.createElement('textarea');node.id='native-ime-reference';document.body.append(node);node.focus()});
 await ime.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});await ime.send('Input.imeSetComposition',{text:'中文',selectionStart:2,selectionEnd:2});await ime.send('Input.insertText',{text:'中文'});
 const nativeIme=await page.locator('#native-ime-reference').inputValue();await page.locator('#native-ime-reference').evaluate(node=>node.remove());
 check(nativeIme==='中文','native IME fixture failed: '+nativeIme);
 for(const [suffix,finalText] of [[' ','中文'],['','中文'],[' ','hello'],['','hello']]){await set(p.token+suffix,[p]);await caret(p.token.length+suffix.length);await ime.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});await ime.send('Input.imeSetComposition',{text:finalText,selectionStart:finalText.length,selectionEnd:finalText.length});await ime.send('Input.insertText',{text:finalText});check((await state()).text.endsWith(finalText)&&!(await state()).text.includes('zhong')&&(await state()).mentions.length===1,'native composition damaged Agent with suffix '+JSON.stringify(suffix)+': '+JSON.stringify(await state()))}
 await page.keyboard.press('Control+z');check((await state()).text===p.token&&(await state()).mentions.length===1,'undo split native composition identity: '+JSON.stringify(await state()));await page.keyboard.press('Control+y');check((await state()).text===p.token+' hello'&&(await state()).mentions.length===1,'redo lost native composition identity');

 const draftKey='weacon:chat-composer-draft:v1:fixture-task:fixture-chat';
 const recoverDuringComposition=async(base,updates,expected)=>{
   await set(base,base.includes(p.token)?[p]:[]);await caret(base.length);
   await ime.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
   for(const update of updates){await page.evaluate(({text,mentions})=>window.test.set(text,mentions),update);await page.waitForFunction(text=>window.test.snapshot().text===text,update.text)}
   await ime.send('Input.insertText',{text:'中文'});
   await page.waitForFunction(text=>window.test.snapshot().text===text,expected);
   check((await state()).text===expected,'IME overwrote recovered draft');
   await page.waitForFunction(({key,text})=>text?JSON.parse(localStorage.getItem(key)||'{}').input===text:localStorage.getItem(key)===null,{key:draftKey,text:expected});
 };
 const base=p.token+' 原草稿';
 await recoverDuringComposition(base,[{text:base+'\\n\\n恢复的提示词',mentions:[p]}],base+'中文\\n\\n恢复的提示词');
 check((await state()).mentions.length===1&&await tags.count()===1,'recovery lost original Agent metadata');
 await recoverDuringComposition(base,[{text:t.token+' 回填\\n\\n'+base,mentions:[t,p]}],t.token+' 回填\\n\\n'+base+'中文');
 check((await state()).mentions.length===2&&await tags.count()===2,'recovery lost incoming Agent metadata');
 await page.keyboard.press('Control+z');check((await state()).text===base+'中文'&&(await state()).mentions.length===1,'undo recovery damaged committed IME text');
 await page.keyboard.press('Control+y');check((await state()).text===t.token+' 回填\\n\\n'+base+'中文'&&(await state()).mentions.length===2,'redo recovery lost Agent metadata');
 await recoverDuringComposition(base,[{text:base+'\\n\\n回填一',mentions:[p]},{text:base+'\\n\\n回填一\\n\\n回填二',mentions:[p]}],base+'中文\\n\\n回填一\\n\\n回填二');
 await recoverDuringComposition('',[{text:p.token+' 恢复的提示词',mentions:[p]}],'中文\\n\\n'+p.token+' 恢复的提示词');
 check((await state()).mentions.length===1&&await tags.count()===1,'empty draft recovery lost Agent metadata');
 await recoverDuringComposition(base,[{text:'',mentions:[]}],'');
 check((await state()).mentions.length===0&&await tags.count()===0,'explicit clear resurrected draft metadata');
 await page.evaluate(text=>window.test.message(text),p.token+' 正文里的普通字面量：@'+p.label);
 await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('正文里的普通字面量'));
 check(await page.locator('#message .tag').count()===1,'message promoted literal display name to a tag');
 await page.evaluate(text=>window.test.message(text),'@'+p.label+' 这个能做啥');
 await page.waitForFunction(()=>document.querySelector('#message').textContent.endsWith('这个能做啥'));
 check(await page.locator('#message .tag').count()===1,'normalized native history lost tag fallback');
 await ime.detach();
 await editor.dispatchEvent('compositionstart',{data:''});await editor.dispatchEvent('keydown',{key:'Enter',code:'Enter',keyCode:229,isComposing:true});await editor.dispatchEvent('compositionend',{data:'中文'});check(await page.evaluate(()=>window.test.sent.length===0),'IME Enter submitted message');
 await page.evaluate(()=>window.test.expand(true));await caret((await state()).text.length);await page.keyboard.press('Enter');check((await state()).text.includes('\\n'),'expanded Enter did not insert newline');
 await page.keyboard.press('Tab');check((await state()).text.endsWith('\\n  '),'Tab indent lost textarea bridge');
 await page.evaluate(()=>window.test.expand(false));await editor.press('Enter');await page.waitForFunction(()=>window.test.sent.length===1);check((await state()).text==='','send did not clear draft');await editor.press('Control+z');check((await state()).text==='','send left old undo identity');
 await set(p.token+' 请验收',[p]);await caret(0,(await state()).text.length);await page.keyboard.insertText('替换整段');check((await state()).text==='替换整段','selection replace split tag');
 await set(p.token+' 帮我验收一下这个功能',[p]);await page.mouse.move(0,0);await page.screenshot({path:${JSON.stringify(path.join(output,'implemented-dark.png'))}});
 await page.evaluate(()=>window.test.disable(true));check(await editor.getAttribute('contenteditable')==='false','disabled editor is editable');await set('',[]);check(await editor.getAttribute('contenteditable')==='false','clearing draft re-enabled a disabled editor');await page.evaluate(()=>window.test.disable(false));await set(p.token+' 帮我验收一下这个功能',[p]);
 await page.evaluate(()=>window.test.theme('light'));await page.screenshot({path:${JSON.stringify(path.join(output,'implemented-light.png'))}});
 await page.evaluate(()=>window.test.theme('dark'));await page.setViewportSize({width:375,height:650});await set(p.token+' '+p.token+' 请验收',[p]);await page.waitForTimeout(100);
 check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'mobile horizontal overflow');await page.screenshot({path:${JSON.stringify(path.join(output,'implemented-mobile.png'))}});
 await page.evaluate(()=>window.test.switchChat('other-chat'));await page.waitForFunction(()=>window.test.snapshot().text==='');await page.getByRole('textbox').press('Control+z');check((await state()).text==='','Chat switch retained undo history');
 await page.evaluate(()=>window.test.switchChat('fixture-chat'));await page.waitForFunction(()=>window.test.snapshot().mentions.length===1&&document.querySelectorAll('#frame [data-agent-mention]').length===2);
 check((await state()).text===p.token+' '+p.token+' 请验收','draft restore lost labels or identities');
 await set('@',[]);await caret(1);
 await page.evaluate(()=>window.test.openTargets(''));
 await page.getByText('可直接选择 DevBox，也可展开选择 Task。',{exact:true}).waitFor();
 await page.locator('#devbox-options').getByText('预发机',{exact:true}).click();
 await page.waitForFunction(()=>window.test.snapshot().mentions[0]?.devboxId==='staging-02');
 check((await state()).mentions[0].taskId===undefined,'Machine selection included a Task');
 check(targetRequests.every(id=>id===null),'Selecting a machine preloaded its Tasks');
 await set('@',[]);await caret(1);
 await page.evaluate(()=>window.test.openTargets(''));
 await page.getByRole('button',{name:'展开 预发机 的 Task'}).click();
 check((await state()).mentions.length===0,'Expanding the machine changed the draft');
 await page.locator('#devbox-options').getByText('支付重构',{exact:true}).waitFor();
 await editor.focus();
 await editor.press('ArrowDown');
 await editor.press('Enter');
 await page.waitForFunction(()=>window.test.snapshot().mentions[0]?.taskId==='payments-task');
 check(targetRequests.includes('staging-02'),'Task expansion did not request the selected machine');
 const selectedTarget=(await state()).mentions[0];
 check(await editor.innerText().then(text=>text.includes('预发机 / 支付重构')),'The editor lost the DevBox/Task label');
 await page.evaluate(mention=>window.test.reloadTargetHistory(mention),selectedTarget);
 await page.waitForFunction(()=>document.querySelector('#message .tag')?.textContent.includes('支付重构'));
 const renderedTarget=await page.locator('#message').innerText();
 check(renderedTarget.includes('新建 Chat')&&!renderedTarget.includes('staging-02')&&!renderedTarget.includes('weacon-devbox-target'),'History exposed the model prompt instead of a label');
 const mixedRecall=await page.evaluate(mention=>window.test.recallMixedTarget(mention),selectedTarget);
 check(mixedRecall.text==='@预发机 / 支付重构'&&mixedRecall.mentions.length===0,'Recalling a linked reference enabled an implicit create');
 await set(selectedTarget.token,[selectedTarget]);await caret(selectedTarget.token.length);await page.keyboard.press('Backspace');
 await page.waitForFunction(()=>window.test.snapshot().text===''&&window.test.snapshot().mentions.length===0);
 await page.keyboard.press('Control+z');
 await page.waitForFunction(()=>window.test.snapshot().mentions[0]?.taskId==='payments-task');
 const targetTags=page.locator('#frame [data-devbox-mention]');
 for(const [mode,prefix,suffix] of [
   ['dark',selectedTarget.token+' ',''],
   ['light',selectedTarget.token,''],
   ['dark',selectedTarget.token+' 对比 ','的改动'],
   ['light','先看 ','再看 '+selectedTarget.token],
 ]){
   await page.evaluate(mode=>window.test.theme(mode),mode);
   await set(prefix+suffix,[selectedTarget]);await caret(prefix.length);
   await page.keyboard.insertText('@');
   await page.evaluate(()=>window.test.openTargets(''));
   await page.getByRole('button',{name:'展开 预发机 的 Task'}).click();
   await page.locator('#devbox-options').getByText('账单核对',{exact:true}).click();
   const inserted=prefix+(prefix===selectedTarget.token?' ':'')+'@devbox:staging-02:task:billing-task ';
   await page.waitForFunction(pos=>window.test.snapshot().selection[0]===pos,inserted.length);
   check((await state()).text===inserted+suffix&&await targetTags.count()===2,'Task selection replaced another tag or damaged text');
   await page.keyboard.insertText('这里');
   check((await state()).text===inserted+'这里'+suffix,'typing did not continue after the new Task');
   await targetTags.filter({hasText:'账单核对'}).getByRole('button').click();
   check(await targetTags.count()===1&&(await state()).mentions[0]?.taskId==='payments-task','deleting one Task lost the other');
   await page.keyboard.press('Control+z');
   await page.waitForFunction(()=>window.test.snapshot().mentions.length===2);
   check(await targetTags.count()===2,'undo did not restore both Task tags');
 }
 await page.evaluate(()=>window.test.switchChat('other-chat'));await page.waitForFunction(()=>window.test.snapshot().text==='');
 await page.evaluate(()=>window.test.switchChat('fixture-chat'));await page.waitForFunction(()=>document.querySelectorAll('#frame [data-devbox-mention]').length===2);
 check((await state()).mentions.length===2,'Task tags were lost on draft restore');
 const recalled=await page.evaluate(()=>window.test.reloadMultiTargetHistory());
 check(recalled.text===(await state()).text&&recalled.mentions.length===2,'multi-Task history recall lost a tag');
 await page.waitForFunction(()=>document.querySelectorAll('#message [data-devbox-mention]').length===2);
 const rendered=await page.locator('#message').textContent();
 check(rendered==='先看 @预发机 / 账单核对 这里再看 @预发机 / 支付重构','Task history labels changed order: '+rendered);
 await page.mouse.move(0,0);
 await page.screenshot({path:${JSON.stringify(path.join(output,'task-tags.png'))}});
 check(errors.length===0,'browser errors: '+errors.join(' | '));
 return {checks,errors,screenshots:${JSON.stringify(output)}};
}`;

try {
  const cache = path.join(os.homedir(), '.cache/ms-playwright');
  const executable = fs.readdirSync(cache).filter(x=>/^chromium-\d+$/.test(x)).sort().reverse().flatMap(x=>['chrome-linux64/chrome','chrome-linux/chrome'].map(s=>path.join(cache,x,s))).find(fs.existsSync);
  const config = path.join(temp,'config.json'), checkFile = path.join(temp,'check.js');
  fs.writeFileSync(config,JSON.stringify({browser:{browserName:'chromium',launchOptions:{headless:true,...executable?{executablePath:executable}:{}}}}));
  fs.writeFileSync(checkFile,script);
  cli(['open','about:blank',`--config=${config}`]);
  const result=cli(['run-code',`--filename=${checkFile}`]);
  assert.match(result, /"checks":74/);
  console.log(result.split('### Ran Playwright code')[0].trim());
} finally {
  try { cli(['close']); } catch { /* Preserve original failure. */ }
  fs.rmSync(temp,{recursive:true,force:true});
}
