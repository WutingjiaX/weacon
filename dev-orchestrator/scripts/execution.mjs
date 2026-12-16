import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Configure the runner once in its service environment. Chat input cannot select its identity.
export const TEAM = Number(process.env.WEACON_ORCHESTRATOR_TEAM_ID);
export const SOURCE = process.env.WEACON_ORCHESTRATOR_DEVBOX_ID?.trim();
export const TASK = process.env.WEACON_ORCHESTRATOR_TASK_ID?.trim();

function checkConfig() {
  if (!Number.isSafeInteger(TEAM) || TEAM <= 0 || !SOURCE || !TASK ||
      ![SOURCE, TASK].every(id => /^[\w-]{1,128}$/.test(id))) {
    throw new Error('请为执行机配置 WEACON_ORCHESTRATOR_TEAM_ID、WEACON_ORCHESTRATOR_DEVBOX_ID 和 WEACON_ORCHESTRATOR_TASK_ID');
  }
}

export function requireExecutionHome() {
  checkConfig();
  const home = join(homedir(), '.weacon');
  if (readFileSync(join(home, 'agent-id'), 'utf8').trim() !== SOURCE) {
    throw new Error('固定执行机的 Weacon 设备身份已变化，已停止操作');
  }
  return join(home, 'dev-orchestrator', String(TEAM), SOURCE, TASK);
}

export function checkSource(page) {
  checkConfig();
  if (!page.ok || page.teamId !== TEAM || page.sourceDevboxId !== SOURCE || !Array.isArray(page.agents)) {
    throw new Error('无法核实所选团队 的固定来源 DevBox，请检查执行机授权和绑定');
  }
}

export function rootReady(cli) {
  const targets = cli(['chat', 'targets', '--devbox', SOURCE]);
  return targets.ok === true && Array.isArray(targets.devboxes) && targets.devboxes.some(device =>
    device.devboxId === SOURCE && device.status === 'online' && Array.isArray(device.tasks) &&
    device.tasks.some(task => task.taskId === TASK));
}

// Recheck before mutations, including requirement creation before the first discover.
export function requireWriteAccess(cli) {
  checkSource(cli(['orchestrator', 'agents', '--team-id', String(TEAM)]));
  if (!rootReady(cli)) throw new Error('固定执行机离线、授权失效或总 Task 未就绪，已停止写操作');
}
