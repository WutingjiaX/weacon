// Isolated browser fixture using real product components. No Next server, DB or model API.
// Usage: node bin/dsh-browser.fixture.mjs /path/to/an/esbuild-install-prefix
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(path.resolve(process.argv[2] || '/tmp/weacon-dsh-browser'), 'package.json'));
const { build } = await import(pathToFileURL(require.resolve('esbuild')).href);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-dsh-ui-'));
const component = name => JSON.stringify(path.join(root, 'app/components', name + '.tsx'));
const entry = path.join(temporary, 'fixture.tsx');
fs.writeFileSync(entry, `
import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ThemeProvider,useTheme} from ${JSON.stringify(path.join(root,'theme/ThemeProvider.tsx'))};
import {DshModelSelector} from ${component('DshModelSelector')};
import {DshApprovalCard} from ${component('DshApprovalCard')};
import {AskUserQuestionCard} from ${component('AskUserQuestionCard')};
function Fixture(){
 const theme=useTheme();
 const [selection,setSelection]=useState({model:'dsh:fixture:one',effort:''});
 const [approval,setApproval]=useState('pending');
 const [question,setQuestion]=useState('pending');
 return <main style={{maxWidth:720,margin:'24px auto',padding:16}}>
  <h1>DeepSeek Harness 交互验证</h1><button onClick={theme.toggle}>切换主题</button>
  <section style={{padding:'24px 0'}}><h2>模型选择</h2>
   <DshModelSelector chatId="fixture-chat" models={[
    {id:'dsh:fixture:one',displayName:'模型 A',supportedReasoningEfforts:[{reasoningEffort:'high'}]},
    {id:'dsh:fixture:two',displayName:'模型 B',supportedReasoningEfforts:[]}]}
    settings={selection} defaultModel="dsh:fixture:one" disabled={false} running={false} onSaved={setSelection} onSavingChange={()=>{}}/>
   <output aria-label="保存的模型">{selection.model} {selection.effort}</output>
  </section>
  <section style={{padding:'24px 0'}}><h2>单次授权</h2>
   <DshApprovalCard chatId="fixture-chat" status={approval} onAnswered={()=>setApproval('answered')}
    interaction={{type:'ask-user-question',kind:'approval',requestId:'approval-fixture',toolUseId:'tool-fixture',questions:[],
    toolName:'bash',reason:'本次命令需要访问额外目录。拒绝后不得执行本次操作。'}}/>
  </section>
  <section><h2>原生计划提问</h2>
   <AskUserQuestionCard taskId="fixture-task" chatId="fixture-chat" status={question} onAnswered={()=>setQuestion('answered')}
    interaction={{type:'ask-user-question',kind:'question',requestId:'question-fixture',toolUseId:'question-tool',questions:[{
    answerKey:'q1',header:'Plan',question:'是否采用这个计划？',detail:'计划详情：先检查仓库，再执行有针对性的验证。',multiSelect:false,
    options:[{label:'采用',description:'执行已展示的计划'},{label:'修改计划',description:'先补充缺失的验证步骤'}]}]}}/>
  </section>
 </main>;
}
createRoot(document.getElementById('root')).render(<ThemeProvider><Fixture/></ThemeProvider>);
`);
await build({ entryPoints: [entry], outfile: path.join(temporary, 'bundle.js'), bundle: true, platform: 'browser', format: 'iife',
  jsx: 'automatic', nodePaths: [path.join(root, 'node_modules')],
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), 'process.env.NEXT_PUBLIC_BASE_PATH': JSON.stringify('') },
});
const calls = [];
const server = http.createServer(async (req, res) => {
  if (req.url === '/bundle.js') { res.setHeader('content-type', 'application/javascript'); fs.createReadStream(path.join(temporary, 'bundle.js')).pipe(res); return; }
  if (req.url === '/calls') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(calls)); return; }
  if (req.method === 'POST' && req.url?.startsWith('/api/')) {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); calls.push({ path: req.url, body });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.endsWith('/command') ? { ok: true, settings: body.args } : { ok: true, result: { answered: true } })); return;
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>dsh browser fixture</title><div id="root"></div><script src="/bundle.js"></script></html>');
});
server.listen(0, '127.0.0.1', () => console.log(`DSH_UI_FIXTURE=http://127.0.0.1:${server.address().port} PID=${process.pid}`));
function stop() { server.close(() => { fs.rmSync(temporary, { recursive: true, force: true }); process.exit(0); }); }
process.once('SIGINT', stop); process.once('SIGTERM', stop);
