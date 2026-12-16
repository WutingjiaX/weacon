// Render the real search components with isolated responses, without a DB or Agent.
// node bin/global-search-browser.fixture.mjs /tmp/weacon-dsh-browser
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(path.resolve(process.argv[2] || '/tmp/weacon-dsh-browser'), 'package.json'));
const { build } = await import(pathToFileURL(require.resolve('esbuild')).href);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-global-search-'));
const entry = path.join(temporary, 'fixture.tsx');
fs.writeFileSync(entry, `
import {createRoot} from 'react-dom/client';
import {ThemeProvider,useTheme} from ${JSON.stringify(path.join(root, 'theme/ThemeProvider.tsx'))};
import {GlobalSearch} from ${JSON.stringify(path.join(root, 'app/components/GlobalSearch.tsx'))};
function Fixture(){const theme=useTheme();return <main style={{maxWidth:1000,margin:'40px auto',padding:24}}>
 <button onClick={()=>theme.setMode(theme.mode==='dark'?'light':'dark')}>切换主题</button>
 <div style={{width:400,maxWidth:'100%',marginTop:24}}><GlobalSearch/></div>
 </main>;}
createRoot(document.getElementById('root')).render(<ThemeProvider><Fixture/></ThemeProvider>);
`);
await build({ entryPoints: [entry], outfile: path.join(temporary, 'bundle.js'), bundle: true, platform: 'browser', format: 'iife',
  jsx: 'automatic', nodePaths: [path.join(root, 'node_modules')], tsconfig: path.join(root, 'tsconfig.json'),
  define: { 'process.env.NODE_ENV': JSON.stringify('development'), 'process.env.NEXT_PUBLIC_BASE_PATH': JSON.stringify('') },
  plugins: [{ name: 'search-shell-fixture', setup(build) {
    build.onResolve({ filter: /^(next\/link|next\/navigation)$|TeamSpaceContext$/ }, args => ({ path: args.path, namespace: 'fixture-shell' }));
    build.onLoad({ filter: /.*/, namespace: 'fixture-shell' }, args => ({ loader: 'jsx', resolveDir: root,
      contents: args.path === 'next/link' ? `import React from 'react'; export default React.forwardRef(({prefetch,...props},ref)=><a ref={ref} {...props}/>);`
        : args.path === 'next/navigation' ? `export const useRouter=()=>({push:href=>{window.__navigation=href}});`
        : `export const useTeamSpace=()=>({selectScope:()=>{},user:{id:'search-fixture'}});` }));
  } }],
});
const calls = [];
const code = fs.readFileSync(path.join(root, 'app/components/ChatModelCapacityError.tsx'), 'utf8');
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://fixture');
  if (url.pathname === '/bundle.js' || url.pathname === '/bundle.css') {
    res.setHeader('content-type', url.pathname.endsWith('.js') ? 'application/javascript' : 'text/css');
    fs.createReadStream(path.join(temporary, url.pathname.slice(1))).pipe(res); return;
  }
  if (url.pathname === '/calls') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(calls)); return; }
  if (url.pathname.startsWith('/api/')) {
    calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/search') {
      const q = url.searchParams.get('q'), source = url.searchParams.get('source');
      const results = source === 'files' ? ['devbox', 'local'].map((type, index) => ({
        id: `${type}:${q}`, type: 'file', title: q.split('/').at(-1), subtitle: index ? 'MacBook Pro' : 'Weacon 123',
        snippet: q, href: '/download', file: { agentId: type, deviceType: type, path: q, size: 2131 },
      })) : [];
      res.end(JSON.stringify({ ok: true, query: q, results, warnings: [], hasMore: false })); return;
    }
    const operation = url.searchParams.get('operation'), file = url.searchParams.get('absolutePath') || '';
    if (operation === 'download-absolute') { res.setHeader('content-type', 'text/plain'); res.setHeader('content-disposition', 'attachment; filename="file.tsx"'); res.end(code); return; }
    if (operation === 'preview-absolute' && file.endsWith('.svg')) {
      res.setHeader('content-type', 'image/svg+xml'); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"><rect width="640" height="320" fill="#202024"/><text x="240" y="170" fill="white" font-size="32">Weacon</text></svg>'); return;
    }
    if (file.includes('failed')) { res.writeHead(502); res.end(JSON.stringify({ ok: false, error: '文件预览加载失败' })); return; }
    res.end(JSON.stringify({ ok: true, content: code, size: 2131, binary: file.endsWith('.bin'), truncated: file.includes('large') })); return;
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/bundle.css"><div id="root"></div><script src="/bundle.js"></script></html>');
});
server.listen(0, '127.0.0.1', () => console.log(`GLOBAL_SEARCH_FIXTURE=http://127.0.0.1:${server.address().port}`));
function stop() { server.close(() => { fs.rmSync(temporary, { recursive: true, force: true }); process.exit(0); }); }
process.once('SIGINT', stop); process.once('SIGTERM', stop);
