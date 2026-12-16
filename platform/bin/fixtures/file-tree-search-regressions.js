// Playwright CLI function. Run against the isolated TaskFiles harness at :14623.
// The file API is mocked; this never reads or changes a real workspace.
async page => {
  await page.unrouteAll({behavior:'ignoreErrors'});
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const requests = [], cancelled = [], actions = new Map();
  let paths = ['Task-root.md', 'repo', 'repo/src', 'repo/src/TaskRightPanel.tsx', 'repo/src/T_a_s_k.tsx', 'repo/src/other.ts', 'repo/README.md', 'repo/docs', 'repo/docs/readme.md'];
  const entry = (path, relativePath = path) => ({path, relativePath, name:path.split('/').at(-1), type: path.includes('.')?'file':'directory'});
  await page.route('**/api/tasks/test/files**', async route => {
    const url = {searchParams:{get(name){ const part=(route.request().url().split('?')[1]||'').split('&').find(p=>p.startsWith(name+'=')); return part?decodeURIComponent(part.slice(name.length+1)):null; }}};
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      requests.push(body);
      if (body.cancelActionId) { cancelled.push(body.cancelActionId); return route.fulfill({json:{ok:true}}); }
      const id = String(actions.size + 1); actions.set(id,body);
      return route.fulfill({json:{ok:true,actionId:id}});
    }
    if (url.searchParams.get('operation') === 'search-status') {
      const body = actions.get(url.searchParams.get('actionId'));
      if (body.query === 'slow') return route.fulfill({json:{ok:true,status:'running'}});
      const scope = body.path || '';
      let matches = paths.filter(p => !scope || p.startsWith(scope+'/')).filter(p => {
        const value = (body.matchPath ? p.slice(scope?scope.length+1:0) : p.split('/').at(-1)).toLowerCase();
        const query = body.query.toLowerCase();
        if (!body.fuzzy) return value.includes(query);
        let i=0; for(const ch of value)if(ch===query[i])i++; return i===query.length;
      });
      const total = matches.length;
      const start = Number(body.cursor || 0);
      matches = matches.slice(start,start+1);
      const entries = matches.map(p=>({...entry(p, p.slice(scope?scope.length+1:0)),match:true}));
      return route.fulfill({json:{ok:true,status:'done',result:{entries,total,searchVersion:2,matched:entries.length,truncated:total>start+1,nextCursor:total>start+1?String(start+1):undefined,scanTruncated:false}}});
    }
    if (url.searchParams.get('operation') === 'read') return route.fulfill({json:{ok:true,content:'// selected '+url.searchParams.get('path')}});
    const folder = url.searchParams.get('path') || '';
    const entries = paths.filter(p=> p.split('/').slice(0,-1).join('/')===folder).map(p=>entry(p));
    return route.fulfill({json:{ok:true,entries}});
  });
  await page.goto('http://127.0.0.1:14623');
  const input = page.getByRole('textbox',{name:'查找文件或文件夹'});
  await input.fill('');
  await input.pressSequentially('Task');
  await page.getByText('已显示 3 个匹配 / 3').waitFor();
  await page.locator('[data-file-path="Task-root.md"]').waitFor();
  assert(await page.getByRole('button',{name:'加载更多'}).count()===0, 'all pages load automatically');
  await input.press('ArrowDown');
  await page.locator('[data-file-path="repo/src/T_a_s_k.tsx"]').click();
  await page.locator('.cm-content').filter({hasText:'T_a_s_k.tsx'}).waitFor();
  const selected = await page.locator('[data-file-path="repo/src/T_a_s_k.tsx"]').locator('xpath=ancestor::*[@role="treeitem"]').getAttribute('aria-selected');
  assert(selected==='true','mouse selection must update keyboard selection');
  const opened = page.waitForResponse(r=>r.url().includes('operation=read') && r.url().includes('T_a_s_k'));
  await page.keyboard.press('Enter');
  await opened;
  await page.locator('.cm-content').filter({hasText:'T_a_s_k.tsx'}).waitFor();
  await input.press('Escape');
  await input.fill('Task');
  await page.getByText('已显示 3 个匹配 / 3').waitFor();
  await page.locator('[data-file-path="repo/src/TaskRightPanel.tsx"]').waitFor();
  assert(await page.getByRole('button',{name:'加载更多'}).count()===0,'return to query must retain every page');
  paths=['repo','repo/Task','repo/Task/nested','repo/Task/nested/TaskFile.ts'];
  await page.reload();
  await input.fill('');
  await input.pressSequentially('Task');
  await page.getByText('已显示 2 个匹配 / 2').waitFor();
  await input.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.locator('[data-file-path="repo/Task/nested/TaskFile.ts"]').waitFor();
  assert(await page.locator('[data-file-path="repo/Task/nested/TaskFile.ts"] mark').count()>0,'directory Enter must preserve descendant match and highlighting');
  return {passed:['root files and all search pages render automatically','mouse selection followed by Enter opens the selected file','complete query results survive clearing and returning','directory Enter preserves deep matches']};
}
