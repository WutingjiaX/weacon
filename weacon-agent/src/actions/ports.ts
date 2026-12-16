import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ListeningPort {
  address: string;
  port: number;
  pid: number;
  process: string;
  command: string;
  user?: string;
  protected: boolean;
  protectionReason?: string;
}

export interface ListeningPortScan {
  ports: ListeningPort[];
  /** False when Linux lost its complete `ss` view and only partial `lsof` data remains. */
  complete: boolean;
  degradedReason?: string;
}

interface LsofProcess {
  pid: number;
  process: string;
  user?: string;
}

interface SocketEndpoint {
  address: string;
  port: number;
}

function parseEndpoint(value: string): { address: string; port: number } | null {
  const match = value.trim().replace(/^TCP\s+/, '').match(/^(.*):(\d+)$/);
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const address = match[1].replace(/^\[(.*)\]$/, '$1') || '*';
  return { address, port };
}

/** Parse Linux `ss -H -ltn` output without requiring access to another user's process metadata. */
export function parseSsListeningPorts(output: string): SocketEndpoint[] {
  const rows: SocketEndpoint[] = [];
  for (const line of output.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    // State, Recv-Q, Send-Q, Local Address:Port, Peer Address:Port
    const endpoint = fields.length >= 4 ? parseEndpoint(fields[3]) : null;
    if (endpoint) rows.push(endpoint);
  }

  const seen = new Set<string>();
  return rows
    .filter((row) => {
      const key = `${row.address}:${row.port}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.port - b.port || a.address.localeCompare(b.address));
}

/** Parse lsof's stable, machine-readable `-F` output. Exported for focused tests/reuse. */
export function parseLsofListeningPorts(output: string): Omit<ListeningPort, 'command' | 'protected' | 'protectionReason'>[] {
  let current: LsofProcess | null = null;
  const rows: Omit<ListeningPort, 'command' | 'protected' | 'protectionReason'>[] = [];

  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p') {
      const pid = Number(value);
      current = Number.isInteger(pid) && pid > 0 ? { pid, process: '' } : null;
    } else if (field === 'c' && current) {
      current.process = value;
    } else if (field === 'L' && current) {
      current.user = value;
    } else if (field === 'n' && current) {
      const endpoint = parseEndpoint(value);
      if (endpoint) rows.push({ ...endpoint, ...current });
    }
  }

  const seen = new Set<string>();
  return rows
    .filter((row) => {
      const key = `${row.pid}:${row.address}:${row.port}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.port - b.port || a.address.localeCompare(b.address) || a.pid - b.pid);
}

async function commandLine(pid: number, fallback: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('ps', ['-ww', '-p', String(pid), '-o', 'command='], {
      timeout: 3_000,
      maxBuffer: 256 * 1024,
    });
    return stdout.trim() || fallback;
  } catch {
    return fallback;
  }
}

/**
 * List TCP listening sockets and the owning process. `lsof` is available on
 * the macOS/Linux developer hosts Weacon targets and its `-F` format avoids
 * locale- or column-width-dependent parsing.
 */
export async function scanListeningPorts(): Promise<ListeningPortScan> {
  let lsofRows: ReturnType<typeof parseLsofListeningPorts> = [];
  let lsofError: Error | null = null;
  try {
    const result = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcLfn'], {
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    lsofRows = parseLsofListeningPorts(result.stdout);
  } catch (err) {
    const e = err as { code?: string | number; stdout?: string; message?: string };
    // lsof exits 1 when no files matched; that is a valid empty snapshot.
    if (e.code === 1) lsofRows = parseLsofListeningPorts(e.stdout ?? '');
    else lsofError = new Error(e.code === 'ENOENT' ? 'lsof is not installed' : `lsof failed: ${e.message ?? String(err)}`);
  }

  let socketRows: SocketEndpoint[] = [];
  let ssError: Error | null = null;
  try {
    const result = await execFileAsync('ss', ['-H', '-ltn'], {
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    socketRows = parseSsListeningPorts(result.stdout);
  } catch (err) {
    const e = err as { code?: string | number; message?: string };
    ssError = new Error(e.code === 'ENOENT' ? 'ss is not installed' : `ss failed: ${e.message ?? String(err)}`);
  }

  if (socketRows.length === 0 && lsofRows.length === 0 && lsofError && ssError) {
    throw new Error(`port-list: unable to scan listening sockets (${ssError.message}; ${lsofError.message})`);
  }

  // Linux `ss` exposes every socket without elevated process permissions;
  // lsof enriches the subset whose owner metadata is visible to the agent.
  // macOS has no `ss`, so lsof remains the complete fallback there.
  const lsofIsCompleteFallback = process.platform === 'darwin' && !lsofError;
  const complete = !ssError || lsofIsCompleteFallback;
  const endpoints = !ssError
    ? socketRows
    : lsofRows.map(({ address, port }) => ({ address, port }));
  const commands = new Map<number, string>();
  await Promise.all(
    [...new Set(lsofRows.map((row) => row.pid))].map(async (pid) => {
      const fallback = lsofRows.find((row) => row.pid === pid)?.process ?? '';
      commands.set(pid, await commandLine(pid, fallback));
    }),
  );

  const unusedLsofRows = new Set(lsofRows);
  const rows = endpoints.map((endpoint) => {
    const candidates = [...unusedLsofRows].filter((row) => row.port === endpoint.port);
    const exact = candidates.find((row) => row.address === endpoint.address);
    const visible = exact ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (visible) unusedLsofRows.delete(visible);
    return visible ? { ...endpoint, ...visible } : { ...endpoint, pid: 0, process: '', user: undefined };
  });

  // Preserve any lsof-only rows if ss omitted an address family or platform-specific socket.
  for (const row of unusedLsofRows) rows.push(row);

  const ports = rows.map((row) => {
    const metadataHidden = row.pid === 0;
    const isAgent = row.pid === process.pid;
    const isSupervisor = row.pid === process.ppid;
    return {
      ...row,
      command: metadataHidden ? '' : commands.get(row.pid) || row.process,
      protected: metadataHidden || isAgent || isSupervisor,
      ...(metadataHidden
        ? { protectionReason: '监听进程信息不可见，禁止终止' }
        : isAgent
        ? { protectionReason: 'Weacon agent 自身端口不可终止' }
        : isSupervisor
          ? { protectionReason: 'Weacon supervisor 端口不可终止' }
          : {}),
    };
  }).sort((a, b) => a.port - b.port || a.address.localeCompare(b.address) || a.pid - b.pid);
  return {
    ports,
    complete,
    ...(complete ? {} : { degradedReason: ssError?.message ?? 'complete socket scan unavailable' }),
  };
}

/** Compatibility wrapper for existing live-list and kill callers. */
export async function listListeningPorts(): Promise<ListeningPort[]> {
  return (await scanListeningPorts()).ports;
}

/** Revalidate the live socket before signalling, so a stale UI row cannot kill a reused PID. */
export async function killListeningProcess(pid: number, port: number): Promise<{ pid: number; port: number; signal: 'SIGTERM' }> {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('port-kill: payload.pid must be a positive integer');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('port-kill: payload.port must be an integer between 1 and 65535');
  }

  const live = (await listListeningPorts()).find((row) => row.pid === pid && row.port === port);
  if (!live) throw new Error(`port-kill: process ${pid} is no longer listening on port ${port}`);
  if (live.protected) throw new Error(`port-kill: ${live.protectionReason ?? 'protected Weacon process'}`);

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    throw new Error(`port-kill: failed to terminate process ${pid}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { pid, port, signal: 'SIGTERM' };
}
