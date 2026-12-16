import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import type http from 'node:http';
import * as pty from 'node-pty';
import { WebSocketServer, type WebSocket } from 'ws';
import { weaconHome, tasksRoot } from './identity.js';
import { terminalSessionName, validateTerminalShellId } from './terminal-identity.js';
import { withTerminalTaskLock } from './terminal-task-lock.js';
import type { ActiveAttachment, TerminalList, TerminalMetadata, TerminalOperation, TerminalTicket, TicketEntry } from './terminal-types.js';

export type { TerminalList, TerminalOperation, TerminalTicket } from './terminal-types.js';

const TICKET_TTL_MS = 30_000;
const MAX_PENDING_TICKETS = 32;
const MAX_ACTIVE_ATTACHMENTS = 4;
const SOCKET_HIGH_WATER_BYTES = 1024 * 1024;
const HISTORY_REPLAY_BYTES = 1024 * 1024;
const INSTALL_OUTPUT_BYTES = 8 * 1024;
const MAX_SHELLS_PER_TASK = 4;

export interface TerminalController {
  shutdown: (reason?: string) => Promise<void>;
}

const tickets = new Map<string, TicketEntry>();
const attachments = new Set<ActiveAttachment>();
let tmuxInstallation: Promise<void> | undefined;

function terminalsDirectory(): string {
  const directory = path.join(weaconHome(), 'task-terminals');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function validateTaskId(value: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new Error('terminal-ticket: invalid taskId');
  return value;
}

function taskKey(taskId: string): string {
  return crypto.createHash('sha256').update(validateTaskId(taskId)).digest('hex').slice(0, 24);
}

function sessionName(taskId: string, shellId: string): string {
  return terminalSessionName(taskKey(taskId), shellId);
}

function metadataPath(taskId: string, shellId: string): string {
  return path.join(terminalsDirectory(), `${taskKey(taskId)}.${validateTerminalShellId(shellId)}.json`);
}

function legacyMetadataPath(taskId: string): string {
  return path.join(terminalsDirectory(), `${taskKey(taskId)}.json`);
}

function tombstonePath(taskId: string): string {
  return path.join(terminalsDirectory(), `${taskKey(taskId)}.deleted`);
}

function terminalCwd(taskId: string, workspace: 'task' | 'home' = 'task'): string {
  if (workspace === 'home') return fs.realpathSync(os.homedir());
  try {
    const taskRoot = fs.realpathSync(path.resolve(tasksRoot(), validateTaskId(taskId)));
    const cwd = fs.realpathSync(path.join(taskRoot, 'worktree'));
    if (!fs.statSync(cwd).isDirectory() || !cwd.startsWith(`${taskRoot}${path.sep}`)) {
      throw new Error('invalid worktree');
    }
    return cwd;
  } catch {
    throw new Error('terminal-ticket: task worktree not found');
  }
}

function tmuxAvailable(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function executablePath(name: string): string | null {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue searching PATH.
    }
  }
  return null;
}

function installCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-INSTALL_OUTPUT_BYTES);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `exit code ${code ?? 'unknown'}`));
    });
  });
}

async function installTmux(): Promise<void> {
  const aptGet = executablePath('apt-get');
  if (!aptGet) {
    throw new Error('terminal-ticket: tmux is missing and automatic installation requires apt-get');
  }
  const root = typeof process.getuid === 'function' && process.getuid() === 0;
  const sudo = root ? null : executablePath('sudo');
  if (!root && !sudo) {
    throw new Error('terminal-ticket: tmux is missing and automatic installation requires passwordless sudo');
  }
  const runApt = async (args: string[]) => {
    try {
      if (root) await installCommand(aptGet, args);
      else await installCommand(sudo as string, ['-n', aptGet, ...args]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`terminal-ticket: automatic tmux installation failed: ${detail}`);
    }
  };
  await runApt(['update']);
  await runApt(['install', '-y', 'tmux']);
  if (!tmuxAvailable()) {
    throw new Error('terminal-ticket: tmux installation completed but tmux is still unavailable on PATH');
  }
}

async function ensureTmux(): Promise<void> {
  if (tmuxAvailable()) return;
  if (process.env.WEACON_INSTALL_TMUX !== '1') {
    throw new Error('terminal-ticket: install tmux on this machine before opening a terminal');
  }
  tmuxInstallation ??= installTmux().finally(() => {
    tmuxInstallation = undefined;
  });
  await tmuxInstallation;
}

function tmux(args: string[], ignoreFailure = false): boolean {
  try {
    execFileSync('tmux', args, { stdio: 'ignore' });
    return true;
  } catch {
    if (ignoreFailure) return false;
    throw new Error(`terminal-ticket: tmux ${args[0] ?? 'command'} failed`);
  }
}

function hasSession(name: string): boolean {
  return tmux(['has-session', '-t', `=${name}`], true);
}

function captureHistory(name: string): string {
  try {
    const history = execFileSync(
      'tmux',
      ['capture-pane', '-p', '-J', '-S', '-5000', '-t', `=${name}:`],
      { encoding: 'utf8', maxBuffer: HISTORY_REPLAY_BYTES * 4 },
    );
    return history.length <= HISTORY_REPLAY_BYTES ? history : history.slice(-HISTORY_REPLAY_BYTES);
  } catch {
    return '';
  }
}

function readMetadata(taskId: string, shellId: string): TerminalMetadata | null {
  try {
    return JSON.parse(fs.readFileSync(metadataPath(taskId, shellId), 'utf8')) as TerminalMetadata;
  } catch {
    if (shellId !== 'default') return null;
    try {
      const legacy = JSON.parse(fs.readFileSync(legacyMetadataPath(taskId), 'utf8')) as Omit<TerminalMetadata, 'version' | 'shellId' | 'name'>;
      const migrated: TerminalMetadata = { ...legacy, version: 3, shellId: 'default', name: 'Shell 1' };
      writeMetadata(migrated);
      fs.unlinkSync(legacyMetadataPath(taskId));
      return migrated;
    } catch {
      return null;
    }
  }
}

function writeMetadata(metadata: TerminalMetadata): void {
  const destination = metadataPath(metadata.taskId, metadata.shellId);
  const temporary = `${destination}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, destination);
}

function listMetadata(taskId: string): TerminalMetadata[] {
  // Reading default performs the one-time v2 metadata migration.
  readMetadata(taskId, 'default');
  const prefix = `${taskKey(taskId)}.`;
  return fs.readdirSync(terminalsDirectory())
    .filter((file) => file.startsWith(prefix) && file.endsWith('.json'))
    .flatMap((file) => {
      try {
        const metadata = JSON.parse(fs.readFileSync(path.join(terminalsDirectory(), file), 'utf8')) as TerminalMetadata;
        return metadata.taskId === taskId && metadata.version === 3 ? [metadata] : [];
      } catch {
        return [];
      }
    })
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

function purgeTaskSessions(taskId: string): number {
  const metadata = listMetadata(taskId);
  invalidateShellTickets(taskId, null);
  closeShellAttachments(taskId, null, 'terminal-terminated');
  const sessionPrefix = `weacon-task-${taskKey(taskId)}`;
  let sessionNames: string[] = [];
  try {
    sessionNames = execFileSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' })
      .split('\n')
      .filter((name) => name === sessionPrefix || name.startsWith(`${sessionPrefix}-`));
  } catch {
    // No tmux server means there is nothing left to terminate.
  }
  for (const name of sessionNames) tmux(['kill-session', '-t', `=${name}`], true);
  for (const shell of metadata) {
    try { fs.unlinkSync(metadataPath(taskId, shell.shellId)); } catch { /* Already removed. */ }
  }
  return Math.max(0, ...metadata.map((shell) => shell.generation));
}

function configureSession(name: string): void {
  tmux(['set-window-option', '-t', `=${name}:`, 'history-limit', '100000']);
  // Keep mouse gestures in xterm so dragging selects text for normal browser
  // copy. tmux mouse mode would encode the drag as terminal input, repeatedly
  // clearing xterm's selection and activating tmux UI under the pointer.
  // configureSession also runs when attaching, so this repairs older sessions.
  tmux(['set-window-option', '-t', `=${name}:`, 'mouse', 'off']);
}

function scrollSession(name: string, lines: number): void {
  const amount = Math.max(1, Math.min(100, Math.abs(lines)));
  // -e leaves copy-mode automatically after scrolling back to the bottom.
  // Ignore races with session shutdown instead of dropping the WebSocket.
  if (!tmux(['copy-mode', '-e', '-t', `=${name}:`], true)) return;
  tmux(['send-keys', '-t', `=${name}:`, '-X', '-N', String(amount), lines < 0 ? 'scroll-up' : 'scroll-down'], true);
}

function createSession(taskId: string, shellId: string, cwd: string, generation: number, label?: string): TerminalMetadata {
  const name = sessionName(taskId, shellId);
  const shell = process.env.SHELL || (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash');
  tmux(['new-session', '-d', '-s', name, '-c', cwd, shell]);
  try {
    configureSession(name);
    const previous = readMetadata(taskId, shellId);
    const metadata: TerminalMetadata = {
      version: 3,
      taskId,
      shellId,
      name: label ?? previous?.name ?? 'Shell',
      sessionName: name,
      cwd,
      generation,
      createdAt: previous?.createdAt ?? new Date().toISOString(),
      ...(previous ? { restartedAt: new Date().toISOString() } : {}),
    };
    writeMetadata(metadata);
    return metadata;
  } catch (error) {
    tmux(['kill-session', '-t', `=${name}`], true);
    throw error;
  }
}

function ensureSession(taskId: string, shellId: string, cwd: string): TerminalMetadata {
  const name = sessionName(taskId, shellId);
  const previous = readMetadata(taskId, shellId);
  if (hasSession(name)) {
    // Apply current terminal behavior to sessions created by older agents too.
    configureSession(name);
    return previous ?? createMetadataForExisting(taskId, shellId, cwd, name);
  }
  return createSession(taskId, shellId, cwd, (previous?.generation ?? 0) + 1, previous?.name ?? (shellId === 'default' ? 'Shell 1' : 'Shell'));
}

function createMetadataForExisting(taskId: string, shellId: string, cwd: string, session: string): TerminalMetadata {
  const metadata: TerminalMetadata = {
    version: 3,
    taskId,
    shellId,
    name: shellId === 'default' ? 'Shell 1' : 'Shell',
    sessionName: session,
    cwd,
    generation: 1,
    createdAt: new Date().toISOString(),
  };
  writeMetadata(metadata);
  return metadata;
}

function closeShellAttachments(taskId: string, shellId: string | null, reason: string): void {
  for (const attachment of [...attachments]) {
    if (attachment.taskId !== taskId || (shellId !== null && attachment.shellId !== shellId)) continue;
    if (attachment.socket.readyState === attachment.socket.OPEN) {
      attachment.socket.send(JSON.stringify({ type: 'shutdown', reason }));
      attachment.socket.close(1012, reason);
    }
    finalizeAttachment(attachment);
  }
}

function invalidateShellTickets(taskId: string, shellId: string | null): void {
  for (const [ticket, entry] of tickets) {
    if (entry.taskId === taskId && (shellId === null || entry.shellId === shellId)) tickets.delete(ticket);
  }
}

function terminateSession(taskId: string, shellId: string, removeMetadata: boolean): number {
  invalidateShellTickets(taskId, shellId);
  closeShellAttachments(taskId, shellId, 'terminal-terminated');
  tmux(['kill-session', '-t', `=${sessionName(taskId, shellId)}`], true);
  const generation = readMetadata(taskId, shellId)?.generation ?? 0;
  if (removeMetadata) {
    try {
      fs.unlinkSync(metadataPath(taskId, shellId));
    } catch {
      // Metadata may not exist.
    }
  }
  return generation;
}

async function issueTerminalTicketUnlocked(
  taskIdValue: string,
  operation: TerminalOperation = 'attach',
  shellIdValue = 'default',
  shellName?: string,
  workspace: 'task' | 'home' = 'task',
): Promise<TerminalTicket | TerminalList> {
  const taskId = validateTaskId(taskIdValue);
  if (operation === 'list') {
    return {
      taskId,
      shells: listMetadata(taskId).map((metadata) => ({
        taskId,
        shellId: metadata.shellId,
        name: metadata.name,
        running: hasSession(metadata.sessionName),
        generation: metadata.generation,
      })),
    };
  }
  const shellId = validateTerminalShellId(shellIdValue);
  const name = sessionName(taskId, shellId);

  if (operation === 'status') {
    return {
      taskId,
      shellId,
      running: hasSession(name),
      generation: readMetadata(taskId, shellId)?.generation ?? 0,
    };
  }
  if (operation === 'terminate') {
    const generation = terminateSession(taskId, shellId, true);
    return { taskId, shellId, running: false, generation };
  }
  if (operation === 'purge') {
    const generation = purgeTaskSessions(taskId);
    fs.writeFileSync(tombstonePath(taskId), `${new Date().toISOString()}\n`, { mode: 0o600 });
    return { taskId, running: false, generation };
  }
  if (operation === 'restore') {
    try {
      fs.unlinkSync(tombstonePath(taskId));
    } catch {
      // A missing tombstone is already restored.
    }
    return { taskId, running: false, generation: 0 };
  }
  if (fs.existsSync(tombstonePath(taskId))) {
    throw new Error('terminal-ticket: task terminal was removed');
  }
  if (operation === 'rename') {
    const metadata = readMetadata(taskId, shellId);
    if (!metadata) throw new Error('terminal-ticket: shell not found');
    const nameValue = String(shellName ?? '').trim();
    if (!nameValue || nameValue.length > 40) throw new Error('terminal-ticket: invalid shell name');
    writeMetadata({ ...metadata, name: nameValue });
    return { taskId, shellId, name: nameValue, running: hasSession(metadata.sessionName), generation: metadata.generation };
  }
  if (operation === 'create') {
    const cwd = terminalCwd(taskId, workspace);
    await ensureTmux();
    const existing = listMetadata(taskId);
    if (existing.length >= MAX_SHELLS_PER_TASK) throw new Error(`terminal-ticket: at most ${MAX_SHELLS_PER_TASK} shells per task`);
    if (readMetadata(taskId, shellId) || hasSession(name)) throw new Error('terminal-ticket: shell already exists');
    const nameValue = String(shellName ?? `Shell ${existing.length + 1}`).trim().slice(0, 40) || `Shell ${existing.length + 1}`;
    const metadata = createSession(taskId, shellId, cwd, 1, nameValue);
    return { taskId, shellId, name: metadata.name, running: true, generation: metadata.generation };
  }
  if (operation === 'restart') {
    const cwd = terminalCwd(taskId, workspace);
    await ensureTmux();
    if (shellId !== 'default' && !readMetadata(taskId, shellId) && !hasSession(name)) {
      throw new Error('terminal-ticket: shell not found');
    }
    const previousGeneration = terminateSession(taskId, shellId, false);
    const metadata = createSession(taskId, shellId, cwd, previousGeneration + 1);
    return { taskId, shellId, name: metadata.name, running: true, generation: metadata.generation };
  }
  if (tickets.size >= MAX_PENDING_TICKETS) throw new Error('terminal-ticket: too many pending tickets');

  const cwd = terminalCwd(taskId, workspace);
  await ensureTmux();
  if (shellId !== 'default' && !readMetadata(taskId, shellId) && !hasSession(name)) {
    throw new Error('terminal-ticket: shell not found');
  }
  const metadata = ensureSession(taskId, shellId, cwd);
  const ticket = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + TICKET_TTL_MS;
  tickets.set(ticket, {
    cwd,
    taskId,
    shellId,
    sessionName: metadata.sessionName,
    generation: metadata.generation,
    expiresAt,
  });
  return {
    ticket,
    taskId,
    shellId,
    name: metadata.name,
    expiresAt: new Date(expiresAt).toISOString(),
    running: true,
    generation: metadata.generation,
  };
}

export async function issueTerminalTicket(
  taskIdValue: string,
  operation: TerminalOperation = 'attach',
  shellIdValue = 'default',
  shellName?: string,
  workspace: 'task' | 'home' = 'task',
): Promise<TerminalTicket | TerminalList> {
  const taskId = validateTaskId(taskIdValue);
  if (operation === 'list' || operation === 'status') {
    return issueTerminalTicketUnlocked(taskId, operation, shellIdValue, shellName, workspace);
  }
  return withTerminalTaskLock(taskId, () => issueTerminalTicketUnlocked(taskId, operation, shellIdValue, shellName, workspace));
}

function consumeTicket(value: string): TicketEntry | null {
  const entry = tickets.get(value);
  tickets.delete(value);
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry;
}

function finalizeAttachment(attachment: ActiveAttachment, cleanupSetupSession = false): void {
  if (attachment.finalizing) return;
  attachment.finalizing = true;
  attachments.delete(attachment);
  if (attachment.resumeTimer) clearInterval(attachment.resumeTimer);
  attachment.output.dispose();
  try {
    attachment.terminal.kill();
  } catch {
    // The tmux client may already have exited. The tmux session stays alive.
  }
  if (cleanupSetupSession && attachment.taskId.startsWith('devbox-setup-')) {
    void withTerminalTaskLock(attachment.taskId, async () => {
      terminateSession(attachment.taskId, attachment.shellId, true);
    }).catch(() => undefined);
  }
}

function startAttachment(socket: WebSocket, ticket: TicketEntry): void {
  const metadata = readMetadata(ticket.taskId, ticket.shellId);
  if (!metadata || metadata.generation !== ticket.generation || !hasSession(ticket.sessionName)) {
    socket.close(1012, 'task terminal unavailable');
    return;
  }
  closeShellAttachments(ticket.taskId, ticket.shellId, 'terminal-taken-over');
  if (attachments.size >= MAX_ACTIVE_ATTACHMENTS) {
    socket.close(1013, 'agent attachment limit reached');
    return;
  }
  const history = captureHistory(ticket.sessionName);
  const terminal = pty.spawn('tmux', ['attach-session', '-t', `=${ticket.sessionName}`], {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    cwd: ticket.cwd,
    env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string>,
  });
  const attachment = {
    taskId: ticket.taskId,
    shellId: ticket.shellId,
    terminal,
    socket,
    finalizing: false,
  } as ActiveAttachment;
  attachment.output = terminal.onData((data) => {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify({ type: 'output', data }));
    if (socket.bufferedAmount < SOCKET_HIGH_WATER_BYTES || attachment.resumeTimer) return;
    terminal.pause();
    attachment.resumeTimer = setInterval(() => {
      if (socket.readyState !== socket.OPEN || attachment.finalizing) {
        if (attachment.resumeTimer) clearInterval(attachment.resumeTimer);
        attachment.resumeTimer = undefined;
        return;
      }
      if (socket.bufferedAmount >= SOCKET_HIGH_WATER_BYTES / 2) return;
      if (attachment.resumeTimer) clearInterval(attachment.resumeTimer);
      attachment.resumeTimer = undefined;
      terminal.resume();
    }, 50);
    attachment.resumeTimer.unref();
  });
  attachments.add(attachment);
  if (history) socket.send(JSON.stringify({ type: 'output', data: history, replay: true }));
  socket.send(JSON.stringify({ type: 'ready', taskId: ticket.taskId, shellId: ticket.shellId }));
  terminal.onExit(() => {
    if (socket.readyState === socket.OPEN) socket.close(1000, 'terminal detached');
    finalizeAttachment(attachment, true);
  });
  socket.on('message', (raw) => {
    try {
      const message = JSON.parse(raw.toString()) as { type?: string; data?: string; cols?: number; rows?: number; lines?: number };
      if (message.type === 'input' && typeof message.data === 'string') terminal.write(message.data);
      if (message.type === 'scroll' && Number.isInteger(message.lines) && message.lines !== 0) {
        scrollSession(ticket.sessionName, Math.max(-100, Math.min(100, message.lines as number)));
      }
      if (message.type === 'resize' && Number.isInteger(message.cols) && Number.isInteger(message.rows)) {
        terminal.resize(Math.max(2, Math.min(500, message.cols as number)), Math.max(1, Math.min(200, message.rows as number)));
      }
    } catch {
      socket.close(1003, 'invalid terminal message');
    }
  });
  socket.on('close', () => finalizeAttachment(attachment, true));
  socket.on('error', () => finalizeAttachment(attachment, true));
}

export function installTerminalWebSocket(server: http.Server): TerminalController {
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://agent.local');
    if (url.pathname !== '/terminal') {
      socket.destroy();
      return;
    }
    const ticket = consumeTicket(url.searchParams.get('ticket') ?? '');
    if (!ticket) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    webSockets.handleUpgrade(req, socket, head, (ws) => webSockets.emit('connection', ws, ticket));
  });
  webSockets.on('connection', (socket, ticket: TicketEntry) => startAttachment(socket, ticket));

  const maintenance = setInterval(() => {
    const now = Date.now();
    for (const [ticket, entry] of tickets) if (entry.expiresAt < now) tickets.delete(ticket);
  }, 15_000);
  maintenance.unref();

  return {
    shutdown: async () => {
      clearInterval(maintenance);
      tickets.clear();
      for (const attachment of [...attachments]) {
        if (attachment.socket.readyState === attachment.socket.OPEN) {
          attachment.socket.send(JSON.stringify({ type: 'shutdown', reason: 'agent-restart' }));
          attachment.socket.close(1012, 'agent-restart');
        }
        finalizeAttachment(attachment, true);
      }
      await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    },
  };
}
