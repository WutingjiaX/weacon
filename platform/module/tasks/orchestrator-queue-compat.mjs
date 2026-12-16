import fs from 'node:fs';
import path from 'node:path';

export const ORCHESTRATOR_QUEUE_PROTOCOL = 17;

function processAlive(pid, server) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
  if (!server || process.platform !== 'linux') return true;
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (!cmdline[0]) return false;
    return cmdline.includes(server) || fs.readlinkSync(`/proc/${pid}/cwd`) === path.dirname(server);
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

/** All running managed releases share the durable Chat FIFO, including the retained ones. */
export function orchestratorQueueReady(env = process.env, isAlive = processAlive) {
  const releaseId = env.WEACON_RELEASE_ID?.trim();
  const stateFile = env.WEACON_PLATFORM_RUNTIME_STATE?.trim();
  const local = env.WEACON_DATABASE_MODE?.trim().toLowerCase() === 'local';
  if (!releaseId && !stateFile) return local;
  if (!releaseId || !stateFile) return false;
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state.orchestratorQueueBlocked) return false;
    const release = state.live ?? (local ? state.candidate : null);
    if (release?.id !== releaseId || release.orchestratorQueueProtocol !== ORCHESTRATOR_QUEUE_PROTOCOL) return false;
    const releases = [state.live, state.candidate, state.previous, ...(Array.isArray(state.retained) ? state.retained : [])];
    return releases.every(item => !item || item.orchestratorQueueProtocol === ORCHESTRATOR_QUEUE_PROTOCOL || !isAlive(item.pid, item.server));
  } catch {
    return false;
  }
}
