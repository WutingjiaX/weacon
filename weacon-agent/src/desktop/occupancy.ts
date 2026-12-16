import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { isUnder, validateNativeFile } from '../local-chats/locator.js';
import { LocalNativeClient } from '../local-chats/native-client.js';
import { LocalNativeFailure } from '../local-chats/native-errors.js';
import type { LocalLocator } from '../local-chats/store.js';

interface ProcessRow { pid: number; parent: number; uid: number; name: string; args: string }
interface ProcessEvidence { home?: string; cwd?: string; transcriptOpen?: boolean; daemon?: boolean }
const options = { encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024 } as const;
const sessionUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function realDirectory(directory: string | undefined): string | undefined {
  if (!directory || !path.isAbsolute(directory)) return undefined;
  try { return fs.realpathSync(directory); } catch { return undefined; }
}

function unixProcessRows(): ProcessRow[] {
  const output = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,uid=,ucomm=,args='], options);
  return output.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), uid: Number(match[3]), name: path.basename(match[4]), args: match[5] }] : [];
  });
}

function processHome(pid: number, provider: LocalLocator['provider']): string | undefined {
  const variable = provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
  try {
    if (process.platform === 'linux') {
      const fields = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0');
      const custom = fields.find(field => field.startsWith(variable + '='))?.slice(variable.length + 1);
      const home = fields.find(field => field.startsWith('HOME='))?.slice(5);
      return realDirectory(custom || (home && path.join(home, provider === 'codex' ? '.codex' : '.claude')));
    }
    // Darwin's ps exposes another same-UID process's environment with eww.
    // Ignore its other values and never log or persist the snapshot.
    const environment = execFileSync('/bin/ps', ['eww', '-p', String(pid), '-o', 'command='], options);
    const value = (key: string) => new RegExp('(?:^| )' + key + '=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)').exec(environment.trim())?.[1];
    const home = value('HOME');
    return realDirectory(value(variable) || (home && path.join(home, provider === 'codex' ? '.codex' : '.claude')));
  } catch { return undefined; }
}

function processCwd(pid: number): string | undefined {
  if (process.platform === 'linux') return realDirectory('/proc/' + pid + '/cwd');
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-w', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'], options);
  return realDirectory(result.stdout?.split('\n').find(line => line.startsWith('n'))?.slice(1));
}

function transcriptOwners(file: string): Set<number> {
  const executable = process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof';
  const result = spawnSync(executable, ['-nP', '-w', '-t', '--', file], options);
  return new Set((result.stdout ?? '').split('\n').map(Number).filter(pid => Number.isInteger(pid) && pid > 0));
}

function processArguments(args: string): string[] {
  return args.split(/\s+/).map(word => word.replace(/^['"]|['"]$/g, ''));
}

/** Returns true only when this process could be running the selected session. */
export function couldOwnDesktopSession(args: string, locator: Pick<LocalLocator, 'sessionId' | 'realHome' | 'realCwd'>,
  evidence: ProcessEvidence): boolean {
  if (evidence.transcriptOpen) return true;
  if (evidence.home && evidence.home !== locator.realHome) return false;
  const words = processArguments(args);
  if (words.includes('--version') || words.includes('--help')) return false;
  const explicit = words.flatMap((word, index) => {
    if (['resume', '--resume', '-r', '--session-id'].includes(word)) {
      const value = words.slice(index + 1).find(option => !option.startsWith('-'));
      return value && sessionUuid.test(value) ? [value] : [];
    }
    const value = /^(?:--resume|--session-id)=(.*)$/.exec(word)?.[1];
    return value && sessionUuid.test(value) ? [value] : [];
  });
  if (explicit.length) return explicit.includes(locator.sessionId);
  if (words.includes('app-server') && evidence.daemon) return false; // verified separately with the native control socket
  if (evidence.cwd && evidence.cwd !== locator.realCwd && !isUnder(locator.realCwd, evidence.cwd)) {
    return words.includes('--all') && words.includes('resume') && evidence.home === locator.realHome;
  }
  // Without exact session data, a native interactive process at the original
  // workdir (or with the same Home and uninspectable cwd) is ambiguous.
  if (evidence.cwd) return true;
  return evidence.home === locator.realHome && !words.includes('app-server');
}

async function verifyCodexDaemon(locator: LocalLocator): Promise<boolean> {
  if (locator.provider !== 'codex') return false;
  const socket = path.join(locator.realHome, 'app-server-control', 'app-server-control.sock');
  try { fs.lstatSync(socket); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  const client = new LocalNativeClient(locator);
  try {
    await client.connect();
    await client.inspect();
    throw new Error('原生会话已在 Codex 服务中打开，请返回原终端');
  } catch (error) {
    if (error instanceof LocalNativeFailure) {
      if (error.kind === 'not-loaded') return true;
      if (error.kind === 'unavailable') return false;
    }
    throw new Error('无法确认 Codex 服务已释放此原生会话，请检查原终端');
  } finally { client.close(); }
}

export async function assertNativeSessionAvailable(locator: LocalLocator, binary: string, knownPids: Set<number>): Promise<void> {
  const file = validateNativeFile(locator);
  const daemon = await verifyCodexDaemon(locator);
  const rows = unixProcessRows();
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const ownKnownProcess = (pid: number) => {
    const visited = new Set<number>();
    while (pid > 1 && !visited.has(pid)) {
      if (knownPids.has(pid)) return true;
      visited.add(pid);
      pid = byPid.get(pid)?.parent ?? 0;
    }
    return false;
  };
  const command = locator.provider === 'codex' ? 'codex' : 'claude';
  const candidates = rows.filter(row => row.uid === os.userInfo().uid && !ownKnownProcess(row.pid)
    && (row.name === command || row.name === path.basename(binary)
      || (row.name === 'node' && processArguments(row.args).slice(1, 3)
        .some(arg => arg === binary || [command, command + '.js'].includes(path.basename(arg))))));
  if (!candidates.length) return;
  const owners = transcriptOwners(file);
  for (const row of candidates) {
    if (couldOwnDesktopSession(row.args, locator, {
      transcriptOpen: owners.has(row.pid), home: processHome(row.pid, locator.provider), cwd: processCwd(row.pid), daemon,
    })) {
      throw new Error('无法确认原生会话已在外部进程释放，请返回原终端或关闭该会话后重试');
    }
  }
}
