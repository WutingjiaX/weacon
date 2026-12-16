// Offline React lifecycle regression. Run with: node bin/codex-api-selector.browser.mjs
// Uses the real selectors with primitive view controls and delayed fetches; no
// Platform server, database, account, or inference endpoint is contacted.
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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-selector-regression-'));
const session = `codex-selector-${process.pid}`;
const cli = (args) => execFileSync('playwright-cli', [`-s=${session}`, ...args], { encoding: 'utf8', timeout: 60_000, cwd: temp });

const sources = Object.fromEntries(Object.entries({ options: 'app/tasks-codex-model-options.ts',
  legacy: 'app/tasks-codex-model-effort-selector.tsx', wrapper: 'app/components/CodexApiModelSelector.tsx' }).map(([key, file]) => [key,
  ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  }).outputText,
]));

const fixture = `(() => {
 const R=window.React; const sources=${JSON.stringify(sources)};
 const simple=tag=>R.forwardRef((props,ref)=>R.createElement(tag,{ref,onClick:props.onClick,'aria-label':props['aria-label'],disabled:props.disabled},props.children));
 const Input=simple('input'); Input.TextArea=simple('textarea');
 const antd={App:{useApp:()=>({message:{success(){},error(){},info(){}}})},Tooltip:props=>props.children,
 Cascader:R.forwardRef((props,ref)=>{R.useImperativeHandle(ref,()=>({focus(){}}));return R.createElement('div',null,R.createElement('button',{id:'legacy-save',onClick:()=>props.onChange(['other','high'])},'save legacy model'),props.children)}),
 Button:simple('button'),Space:simple('div'),Alert:()=>null,Input,Select:simple('select'),Tabs:()=>null,
 Typography:{Text:simple('span'),Paragraph:simple('p')},Modal:()=>null,Popover:props=>R.createElement('div',null,props.children)};
 const modules={'react':R,'antd':antd,'@ant-design/icons':{DownOutlined:()=>null,LoadingOutlined:()=>null},
 '@/theme/ThemeProvider':{useTheme:()=>({mode:'light'})},'@/theme/tokens':{getSemantic:()=>({}),radius:{xs:1},space:{1:1},typography:{fontSize:{xs:10}}},
 './lib/basePath':{withBase:p=>p},'../lib/basePath':{withBase:p=>p},'./components/BusinessTag':{BusinessTag:simple('span')},'./BusinessTag':{BusinessTag:simple('span')},'next/link':{__esModule:true,default:simple('a')}};
 const load=key=>{const exports={};new Function('exports','require',sources[key])(exports,name=>{if(!(name in modules))throw Error('missing '+name);return modules[name]});return exports};
 modules['./tasks-codex-model-options']=modules['../tasks-codex-model-options']=load('options');
 modules['../tasks-codex-model-effort-selector']=load('legacy');const {CodexApiModelSelector}=load('wrapper');
 window.review={saved:0};
 window.fetch=url=>{
  if(url.endsWith('/codex-models'))return new Promise(resolve=>{window.review.releaseCatalog=enabled=>resolve({json:async()=>({ok:true,enabled,personal:false,models:[]})})});
  if(url.endsWith('/command'))return new Promise(resolve=>{window.review.releaseSave=ok=>resolve({ok,json:async()=>({ok,settings:{model:'other',effort:'high'},error:'fixture rejection'})})});
  throw Error('unexpected request '+url);
 };
 const models=[{model:'native',supportedReasoningEfforts:[{reasoningEffort:'high'}]},{model:'other',supportedReasoningEfforts:[{reasoningEffort:'high'}]}];const request={sequence:0};
 function Parent(){const [saving,setSaving]=R.useState(false);const [model,setModel]=R.useState('native');return R.createElement(R.Fragment,null,
  R.createElement('output',{id:'saving'},String(saving)),R.createElement('output',{id:'model'},model),
  R.createElement(CodexApiModelSelector,{chatId:'fixture-chat',cwdPath:'.',models,settings:{model,effort:'high'},disabled:false,running:false,request,
   onSavingChange:setSaving,onSaved:selection=>{window.review.saved++;setModel(selection.model)}}));}
 window.ReactDOM.createRoot(document.getElementById('root')).render(R.createElement(Parent));
})();`;

const fixtureFile = path.join(temp, 'fixture.js');
fs.writeFileSync(fixtureFile, fixture);

const runFile = path.join(temp, 'check.js');
fs.writeFileSync(runFile, `async page => {
 const outcomes=[];
 for(const scenario of [{enabled:true,ok:true},{enabled:true,ok:false},{enabled:false,ok:true}]) {
  await page.goto('about:blank');await page.setContent('<div id="root"></div>');
  await page.addScriptTag({path:${JSON.stringify(reactBrowser)}});await page.addScriptTag({path:${JSON.stringify(fixtureFile)}});
  await page.locator('#legacy-save').click();await page.waitForFunction(()=>window.review.releaseSave && document.querySelector('#saving').textContent==='true');
  await page.evaluate(enabled=>window.review.releaseCatalog(enabled),scenario.enabled);
  // This is the race: discovering the new panel must not unmount the saving child.
  await page.waitForTimeout(50);if(!await page.locator('#legacy-save').count())throw Error('Saving legacy selector was unmounted');
  await page.evaluate(ok=>window.review.releaseSave(ok),scenario.ok);
  await page.waitForFunction(()=>document.querySelector('#saving').textContent==='false');
  if(scenario.enabled)await page.getByRole('button',{name:'Codex 个人 API 模型选择'}).waitFor();
  const result=await page.evaluate(()=>({saving:document.querySelector('#saving').textContent,model:document.querySelector('#model').textContent,saved:window.review.saved}));
  if(result.model!==(scenario.ok?'other':'native') || result.saved!==(scenario.ok?1:0))throw Error('Lost model-save result: '+JSON.stringify(result));
  outcomes.push({...scenario,...result});
 }
 return outcomes;
}`);

try {
  const config = { browser: { browserName: 'chromium', launchOptions: { headless: true } } };
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  const executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH || (fs.existsSync(cache)
    ? fs.readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()
      .flatMap((name) => ['chrome-linux64/chrome', 'chrome-linux/chrome'].map((suffix) => path.join(cache, name, suffix))).find((file) => fs.existsSync(file))
    : undefined);
  if (executable) config.browser.launchOptions.executablePath = executable;
  const configFile = path.join(temp, 'browser.json');
  fs.writeFileSync(configFile, JSON.stringify(config));
  cli(['open', 'about:blank', `--config=${configFile}`]);
  const result = cli(['run-code', `--filename=${runFile}`]);
  assert.match(result, /"saving":"false"/);
  console.log(result.split('### Ran Playwright code')[0].trim());
} finally {
  try { cli(['close']); } catch { /* preserve the original failure */ }
  fs.rmSync(temp, { recursive: true, force: true });
}
