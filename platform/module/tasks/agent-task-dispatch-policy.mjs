/** Match remotes without allowing an unrelated host or a same-name repository. */
/** @param {unknown} value */
export function gitRemoteIdentity(value) {
  if (typeof value !== 'string') return null;
  const remote = value.trim();
  let host;
  let path;
  if (/^(?:https?|ssh|git):\/\//i.test(remote)) {
    try {
      const url = new URL(remote);
      if (url.search || url.hash) return null;
      host = url.port === '22' && url.protocol === 'ssh:' ? url.hostname : url.host;
      path = url.pathname;
    } catch { return null; }
  } else {
    const match = /^(?:[^@/\s]+@)?([a-z0-9.-]+):([^\s]+)$/i.exec(remote);
    if (!match) return null;
    [, host, path] = match;
  }
  const repository = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  return host && repository ? `${host.toLowerCase()}/${repository}` : null;
}

/**
 * @template {{agent_id: string, access_role: string}} Device
 * @param {string[]} devboxIds
 * @param {Device[]} candidates
 * @returns {Device[]}
 */
export function orderedDispatchDevboxes(devboxIds, candidates) {
  const byId = new Map(candidates.map((candidate) => [candidate.agent_id, candidate]));
  const ordered = devboxIds.flatMap((id) => {
    const device = byId.get(id);
    return device ? [device] : [];
  });
  return [...ordered.filter((device) => device.access_role === 'owner'), ...ordered.filter((device) => device.access_role !== 'owner')];
}

/**
 * @param {{name: string, gitUrl: string, branch: string, targetPath: string}[]} repos
 * @param {{name: string, remoteUrl: string | null, status: string}[]} details
 * @returns {({missing: string} | {name: string, branch: string, targetPath: string, gitPath: string})[]}
 */
export function matchDispatchRepositories(repos, details) {
  const byRemote = new Map();
  for (const item of details) {
    const identity = gitRemoteIdentity(item.remoteUrl);
    if (!identity || item.status !== 'ready') continue;
    const matches = byRemote.get(identity) ?? [];
    matches.push(item.name);
    byRemote.set(identity, matches);
  }
  const selected = new Set();
  return repos.map((repo) => {
    const identity = gitRemoteIdentity(repo.gitUrl);
    const names = identity ? byRemote.get(identity) ?? [] : [];
    const name = names.includes(repo.name) ? repo.name : names.length === 1 ? names[0] : undefined;
    if (!name || selected.has(name)) return { missing: repo.name };
    selected.add(name);
    return { name, branch: repo.branch, targetPath: repo.targetPath, gitPath: repo.gitUrl };
  });
}
