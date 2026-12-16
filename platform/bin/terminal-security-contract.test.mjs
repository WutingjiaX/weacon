import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const platformRoot = path.resolve(import.meta.dirname, '..');

test('generic browser action dispatch is session, owner, and allowlist scoped', () => {
  const route = fs.readFileSync(path.join(platformRoot, 'app/api/agents/[id]/action/route.ts'), 'utf8');
  assert.match(route, /parseSession\(token\)/);
  assert.match(route, /agent\.owner_sso_id !== identity\.ssoId/);
  assert.match(route, /BROWSER_ACTIONS\.has\(body\.type\)/);
  assert.doesNotMatch(route.match(/const BROWSER_ACTIONS = new Set\(\[[\s\S]*?\]\);/)?.[0] ?? '', /terminal-ticket|exec/);
});

test('terminal ticket remains behind its dedicated task-viewer and DevBox-use scoped route', () => {
  const route = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/[taskId]/terminal/route.ts'), 'utf8');
  assert.match(route, /getTaskForViewer\(identity\.ssoId, params\.taskId\)/);
  assert.match(route, /requireDevboxUse\(task\.agent_id, identity\)/);
  assert.match(route, /signTerminalGatewayToken/);
  assert.match(route, /payload: \{ taskId: task\.task_id, operation, shellId/);
  assert.match(route, /sessionId: `\$\{task\.task_id\}:\$\{body\.result\.shellId/);
  assert.match(route, /error: '无效的终端操作'/);
});

test('devbox terminal is owner scoped and restricted to the shell or known setup providers', () => {
  const route = fs.readFileSync(path.join(platformRoot, 'app/api/agents/[id]/terminal/route.ts'), 'utf8');
  assert.match(route, /agent\.owner_sso_id !== identity\.ssoId/);
  assert.match(route, /const PROVIDERS = new Set\(\['claude-code', 'codex', 'traex', 'pi', 'dsh'\]\)/);
  assert.match(route, /request\.purpose === 'shell'/);
  assert.match(route, /isDevboxShell \? 'devbox-shell'/);
  assert.match(route, /workspace: 'home'/);
  assert.match(route, /signTerminalGatewayToken/);
  assert.doesNotMatch(route, /request\.taskId|request\.shellId|request\.workspace/);
});

test('supported coding-agent installers expose Add with a temporary setup terminal while Edit stays disabled', () => {
  const detail = fs.readFileSync(path.join(platformRoot, 'app/components/DevboxDetail.tsx'), 'utf8');
  const modal = fs.readFileSync(path.join(platformRoot, 'app/components/AiAgentInstallModal.tsx'), 'utf8');
  assert.match(detail, /aiAgentsLoaded && !row\.available/);
  assert.match(detail, /disabled=\{!manageable \|\| !aiAgentsLoaded \|\| !row\.available \|\| agent\.status !== 'online'\}/);
  assert.match(detail, /setInstallingAiAgent\(configurableRow\)/);
  assert.match(modal, /setup --coding-agent \$\{provider\}/);
  assert.match(modal, /<ShellTerminal/);
  assert.match(modal, /operation: 'terminate'/);
});

test('DevBox detail exposes an owner-only Shell modal immediately after Update', () => {
  const detail = fs.readFileSync(path.join(platformRoot, 'app/components/DevboxDetail.tsx'), 'utf8');
  const header = fs.readFileSync(path.join(platformRoot, 'app/components/DevboxDetailHeader.tsx'), 'utf8');
  const modal = fs.readFileSync(path.join(platformRoot, 'app/components/DevboxShellModal.tsx'), 'utf8');
  assert.match(detail, /<DevboxShellModal/);
  assert.match(header, /onClick=\{onUpdate\}[\s\S]*?onClick=\{onShell\}[\s\S]*?onClick=\{onDelete\}/);
  assert.match(header, /manageable \? <Button size="small" icon=\{<CodeOutlined \/>\}/);
  assert.match(modal, /purpose: 'shell'/);
  assert.match(modal, /<ShellTerminal/);
  assert.match(modal, /onCancel=\{onClose\}/);
  assert.doesNotMatch(modal, /sendBeacon/);
});

test('terminal UI is task-scoped and exposes explicit restart and terminate controls', () => {
  const shell = fs.readFileSync(path.join(platformRoot, 'app/components/TaskShell.tsx'), 'utf8');
  const rightPanel = fs.readFileSync(path.join(platformRoot, 'app/components/TaskRightPanel.tsx'), 'utf8');
  assert.doesNotMatch(shell, /sessionStorage|chatId/);
  assert.match(shell, /controlTerminal\('restart'\)/);
  assert.doesNotMatch(shell, /controlTerminal\('terminate'\)/);
  assert.match(shell, /TaskShell\(\{ taskId, active \}/);
  assert.match(shell, /operation: 'create', shellId/);
  assert.match(shell, /operation: 'terminate', shellId/);
  assert.match(shell, /onTerminate=\{\(\) => closeShell\(activeShellId\)\}/);
  assert.match(shell, /includes\('invalid operation'\)/);
  assert.match(shell, /shells\.length >= 4/);
  assert.match(shell, /if \(!active\) return/);
  assert.match(shell, /if \(!response\.ok \|\| !result\.ok\)/);
  assert.match(shell, /type: 'scroll', lines/);
  assert.match(shell, /stopImmediatePropagation/);
  assert.match(rightPanel, /shellLoaded \? <TaskShell taskId=\{taskId\} active \/> : null/);
  assert.match(rightPanel, /display: activeTab === 'shell' \? 'block' : 'none'/);
  assert.match(shell, /if \(host\.offsetParent === null\) return;/);
});

test('task deletion dispatches task-manager and DevBox-use scoped asynchronous directory cleanup', () => {
  const route = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/[taskId]/route.ts'), 'utf8');
  const access = fs.readFileSync(path.join(platformRoot, 'module/tasks/access.ts'), 'utf8');
  assert.match(route, /getTaskForManager\(identity, params\.taskId\)/);
  assert.match(access, /requireDevboxOwner\(task\.agent_id, identity\)/);
  assert.match(route, /requireDevboxUse\(task\.agent_id, identity\)/);
  assert.match(route, /type: 'task-delete'/);
  assert.match(route, /status: 202/);
  assert.doesNotMatch(route, /await deleteTask\(/);
});

test('task deletion stops task-scoped runtimes before removing files', () => {
  const actions = fs.readFileSync(path.join(platformRoot, '../weacon-agent/src/actions/tasks.ts'), 'utf8');
  const stop = actions.indexOf('await stopTaskRuntime(taskId)');
  const remove = actions.indexOf('fs.rmSync(taskDir', stop);
  assert.ok(stop >= 0);
  assert.ok(remove > stop);
  assert.match(actions, /activeTaskAutomations\.get\(taskId\)/);
  assert.match(actions, /turn\.taskId === taskId/);
  assert.match(actions, /shutdownCodexAppServersForTask\(taskId\)/);
  assert.match(actions, /shutdownTraexAppServersForTask\(taskId\)/);
  assert.match(actions, /interruptPiTurnsForTask\(taskId\)/);
});
