import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startServer } from '../dist/server.js';

const tmuxAvailable = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;

function waitForMessage(socket, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('terminal message timeout')), timeoutMs);
    const listener = (raw) => {
      const message = JSON.parse(raw.toString());
      if (!predicate(message)) return;
      clearTimeout(timeout);
      socket.off('message', listener);
      resolve(message);
    };
    socket.on('message', listener);
  });
}

function waitForOutput(socket, pattern, timeoutMs = 5000) {
  let output = '';
  return waitForMessage(socket, (message) => {
    if (message.type === 'output') output += message.data;
    return pattern.test(output);
  }, timeoutMs);
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) throw new Error(`terminal file timeout: ${filePath}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForTmuxPaneMode(session, expected, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = spawnSync('tmux', ['display-message', '-p', '-t', `=${session}:`, '#{pane_in_mode}'], { encoding: 'utf8' });
    if (result.status === 0 && result.stdout.trim() === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`tmux pane mode did not become ${expected}`);
}

async function action(port, payload) {
  const response = await fetch(`http://127.0.0.1:${port}/action`, {
    method: 'POST',
    headers: { authorization: 'Bearer terminal-test', 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'terminal-ticket', payload }),
  });
  return response.json();
}

function connect(port, ticket) {
  return new WebSocket(`ws://127.0.0.1:${port}/terminal?ticket=${ticket}`);
}

function waitForClose(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('terminal close timeout')), timeoutMs);
    socket.on('error', () => undefined);
    socket.once('close', (code, reason) => {
      clearTimeout(timeout);
      resolve({ code, reason: reason.toString() });
    });
  });
}

test('devbox setup terminal uses home without requiring a task worktree', { skip: !tmuxAvailable }, async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-devbox-terminal-'));
  process.env.HOME = home;
  const server = await startServer(0, { auth: 'terminal-test' });
  try {
    const issued = await action(server.port, {
      taskId: 'devbox-setup-codex',
      operation: 'attach',
      workspace: 'home',
    });
    assert.equal(issued.ok, true, JSON.stringify(issued));
    const socket = connect(server.port, issued.result.ticket);
    await waitForMessage(socket, (message) => message.type === 'ready');
    socket.send(JSON.stringify({ type: 'input', data: 'pwd\n' }));
    await waitForOutput(socket, new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await action(server.port, { taskId: 'devbox-setup-codex', operation: 'terminate', workspace: 'home' });
    await waitForClose(socket);
  } finally {
    await server.close();
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('home terminal scope is limited to DevBox Shell and known coding-agent setup sessions', async () => {
  const server = await startServer(0, { auth: 'terminal-test' });
  try {
    const pi = await action(server.port, { taskId: 'devbox-setup-pi', operation: 'terminate', workspace: 'home' });
    assert.equal(pi.ok, true, JSON.stringify(pi));
    const dsh = await action(server.port, { taskId: 'devbox-setup-dsh', operation: 'terminate', workspace: 'home' });
    assert.equal(dsh.ok, true, JSON.stringify(dsh));
    const shell = await action(server.port, { taskId: 'devbox-shell', operation: 'terminate', workspace: 'home' });
    assert.equal(shell.ok, true, JSON.stringify(shell));
    const arbitrary = await action(server.port, { taskId: 'arbitrary', operation: 'attach', workspace: 'home' });
    assert.equal(arbitrary.ok, false);
    assert.match(arbitrary.error, /invalid home workspace scope/);
    const extraShell = await action(server.port, { taskId: 'devbox-setup-codex', shellId: 'extra', operation: 'attach', workspace: 'home' });
    assert.equal(extraShell.ok, false);
    assert.match(extraShell.error, /invalid home workspace scope/);
    const unknownWorkspace = await action(server.port, { taskId: 'arbitrary', operation: 'attach', workspace: 'elsewhere' });
    assert.equal(unknownWorkspace.ok, false);
    assert.match(unknownWorkspace.error, /invalid workspace/);
  } finally {
    await server.close();
  }
});

test('DevBox Shell survives browser disconnect until explicitly terminated', { skip: !tmuxAvailable }, async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-devbox-shell-'));
  process.env.HOME = home;
  const server = await startServer(0, { auth: 'terminal-test' });
  try {
    const first = await action(server.port, { taskId: 'devbox-shell', operation: 'attach', workspace: 'home' });
    assert.equal(first.ok, true, JSON.stringify(first));
    const socket = connect(server.port, first.result.ticket);
    await waitForMessage(socket, (message) => message.type === 'ready');
    const closing = waitForClose(socket);
    socket.close();
    await closing;

    const resumed = await action(server.port, { taskId: 'devbox-shell', operation: 'attach', workspace: 'home' });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.result.generation, first.result.generation);
    await action(server.port, { taskId: 'devbox-shell', operation: 'terminate', workspace: 'home' });
  } finally {
    await server.close();
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('devbox setup terminal is removed when its browser attachment disconnects', { skip: !tmuxAvailable }, async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-devbox-disconnect-'));
  process.env.HOME = home;
  const server = await startServer(0, { auth: 'terminal-test' });
  try {
    const first = await action(server.port, { taskId: 'devbox-setup-traex', operation: 'attach', workspace: 'home' });
    const socket = connect(server.port, first.result.ticket);
    await waitForMessage(socket, (message) => message.type === 'ready');
    const closing = waitForClose(socket);
    socket.close();
    await closing;

    let recreated;
    const deadline = Date.now() + 5_000;
    do {
      recreated = await action(server.port, { taskId: 'devbox-setup-traex', operation: 'attach', workspace: 'home' });
      if (recreated.ok && recreated.result.generation === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    assert.equal(recreated.ok, true, JSON.stringify(recreated));
    assert.equal(recreated.result.generation, 1);
    await action(server.port, { taskId: 'devbox-setup-traex', operation: 'terminate', workspace: 'home' });
  } finally {
    await server.close();
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('task terminal survives browser disconnect and agent restart until explicitly terminated', { skip: !tmuxAvailable }, async () => {
  const originalHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-terminal-'));
  process.env.HOME = home;
  const taskId = 'persistent-terminal-task';
  const worktree = path.join(home, '.weacon', 'tasks', taskId, 'worktree');
  const marker = path.join(worktree, 'command-finished');
  fs.mkdirSync(worktree, { recursive: true });

  let server = await startServer(0, { auth: 'terminal-test' });
  try {
    const issued = await action(server.port, { taskId, operation: 'attach' });
    assert.equal(issued.ok, true, JSON.stringify(issued));
    assert.equal(issued.result.generation, 1);
    const tmuxSession = `weacon-task-${crypto.createHash('sha256').update(taskId).digest('hex').slice(0, 24)}`;
    const mouseOption = spawnSync('tmux', ['show-window-options', '-v', '-t', `=${tmuxSession}:`, 'mouse'], { encoding: 'utf8' });
    assert.equal(mouseOption.status, 0, mouseOption.stderr);
    assert.equal(mouseOption.stdout.trim(), 'off');
    const firstSocket = connect(server.port, issued.result.ticket);
    await waitForMessage(firstSocket, (message) => message.type === 'ready');
    firstSocket.send(JSON.stringify({ type: 'scroll', lines: -3 }));
    await waitForTmuxPaneMode(tmuxSession, '1');
    firstSocket.send(JSON.stringify({ type: 'input', data: 'q' }));
    await waitForTmuxPaneMode(tmuxSession, '0');
    // The tmux client may exit before it forwards buffered input. Wait for the
    // shell to start, then let it finish only after the browser disconnects.
    const command = [
      ': > command-started',
      'while [ ! -f command-release ]; do sleep 0.05; done',
      // A command echo must not satisfy the history check.
      "printf 'DETACHED_%s\\n' OUTPUT",
      'echo done > command-tmp && mv command-tmp command-finished',
    ].join('; ');
    firstSocket.send(JSON.stringify({ type: 'input', data: command + '\n' }));
    await waitForFile(path.join(worktree, 'command-started'));
    const disconnected = waitForClose(firstSocket);
    firstSocket.close();
    await disconnected;
    fs.writeFileSync(path.join(worktree, 'command-release'), '');

    await waitForFile(marker);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'done');

    await server.close();
    server = await startServer(0, { auth: 'terminal-test' });
    const resumed = await action(server.port, { taskId, operation: 'attach' });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.result.generation, 1);
    const secondSocket = connect(server.port, resumed.result.ticket);
    const replayedHistory = waitForMessage(secondSocket, message =>
      message.type === 'output' && message.replay === true && message.data.includes('DETACHED_OUTPUT'));
    await waitForMessage(secondSocket, (message) => message.type === 'ready');
    await replayedHistory;
    secondSocket.send(JSON.stringify({ type: 'input', data: 'echo WEACON_REATTACHED\n' }));
    await waitForOutput(secondSocket, /WEACON_REATTACHED/);

    const takeoverTicket = await action(server.port, { taskId, operation: 'attach' });
    const oldClose = waitForClose(secondSocket);
    const takeoverSocket = connect(server.port, takeoverTicket.result.ticket);
    await waitForMessage(takeoverSocket, (message) => message.type === 'ready');
    assert.equal((await oldClose).reason, 'terminal-taken-over');

    const createdSecond = await action(server.port, { taskId, shellId: 'second', operation: 'create', name: 'Server' });
    assert.equal(createdSecond.ok, true);
    assert.equal(createdSecond.result.name, 'Server');
    const listed = await action(server.port, { taskId, operation: 'list' });
    assert.deepEqual(listed.result.shells.map((shell) => shell.shellId), ['default', 'second']);
    const secondTicket = await action(server.port, { taskId, shellId: 'second', operation: 'attach' });
    const secondShellSocket = connect(server.port, secondTicket.result.ticket);
    await waitForMessage(secondShellSocket, (message) => message.type === 'ready' && message.shellId === 'second');
    secondShellSocket.send(JSON.stringify({ type: 'input', data: 'echo SECOND_SHELL\n' }));
    await waitForOutput(secondShellSocket, /SECOND_SHELL/);
    assert.equal(takeoverSocket.readyState, WebSocket.OPEN, 'a different shell must not take over the first shell');
    await action(server.port, { taskId, shellId: 'third', operation: 'create', name: 'Third' });
    const concurrentCreates = await Promise.all([
      action(server.port, { taskId, shellId: 'fourth', operation: 'create', name: 'Fourth' }),
      action(server.port, { taskId, shellId: 'fifth', operation: 'create', name: 'Fifth' }),
    ]);
    assert.deepEqual(concurrentCreates.map((result) => result.ok).sort(), [false, true]);
    const capped = await action(server.port, { taskId, operation: 'list' });
    assert.equal(capped.result.shells.length, 4);
    await action(server.port, { taskId, shellId: 'second', operation: 'terminate' });
    assert.equal(takeoverSocket.readyState, WebSocket.OPEN, 'terminating one shell must not close another shell');
    const attachTerminated = await action(server.port, { taskId, shellId: 'second', operation: 'attach' });
    assert.equal(attachTerminated.ok, false);
    assert.match(attachTerminated.error, /shell not found/);
    const restartMissing = await action(server.port, { taskId, shellId: 'missing', operation: 'restart' });
    assert.equal(restartMissing.ok, false);
    assert.match(restartMissing.error, /shell not found/);
    const afterRejectedStarts = await action(server.port, { taskId, operation: 'list' });
    assert.equal(afterRejectedStarts.result.shells.length, 3);

    const staleTicket = await action(server.port, { taskId, operation: 'attach' });
    const restarted = await action(server.port, { taskId, operation: 'restart' });
    assert.equal(restarted.result.generation, 2);
    const staleSocket = connect(server.port, staleTicket.result.ticket);
    const staleClose = await waitForClose(staleSocket);
    assert.equal(staleClose.code, 1006);

    const afterRestart = await action(server.port, { taskId, operation: 'attach' });
    assert.equal(afterRestart.result.generation, 2);
    const restartedSocket = connect(server.port, afterRestart.result.ticket);
    await waitForMessage(restartedSocket, (message) => message.type === 'ready');

    const orphanSession = `${tmuxSession}-orphan`;
    spawnSync('tmux', ['new-session', '-d', '-s', orphanSession], { stdio: 'ignore' });
    const purged = await action(server.port, { taskId, operation: 'purge' });
    assert.equal(purged.result.running, false);
    assert.notEqual(spawnSync('tmux', ['has-session', '-t', `=${orphanSession}`]).status, 0);
    const blockedAfterPurge = await action(server.port, { taskId, operation: 'attach' });
    assert.equal(blockedAfterPurge.ok, false);
    assert.match(blockedAfterPurge.error, /was removed/);
    await action(server.port, { taskId, operation: 'restore' });
    const restored = await action(server.port, { taskId, operation: 'attach' });
    assert.equal(restored.ok, true);

    fs.rmSync(worktree, { recursive: true, force: true });
    const terminated = await action(server.port, { taskId, operation: 'terminate' });
    assert.equal(terminated.result.running, false);
    const status = await action(server.port, { taskId, operation: 'status' });
    assert.equal(status.result.running, false);
  } finally {
    await server.close().catch(() => undefined);
    spawnSync('tmux', ['kill-session', '-t', 'weacon-task-'], { stdio: 'ignore' });
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('terminal installs tmux once before concurrent shell creation', async (t) => {
  process.env.WEACON_INSTALL_TMUX = '1';
  t.after(() => { delete process.env.WEACON_INSTALL_TMUX; });
  const originalHome = process.env.HOME;
  const originalPath = process.env.PATH;
  const originalMarker = process.env.TMUX_TEST_MARKER;
  const originalLog = process.env.TMUX_TEST_LOG;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-terminal-install-tmux-'));
  const bin = path.join(home, 'bin');
  const marker = path.join(home, 'tmux-installed');
  const log = path.join(home, 'install.log');
  fs.mkdirSync(bin, { recursive: true });
  const installer = `#!/bin/sh
printf '%s\\n' "$*" >> "$TMUX_TEST_LOG"
case "$*" in
  *"install -y tmux"*) /usr/bin/touch "$TMUX_TEST_MARKER" ;;
esac
/usr/bin/sleep 0.1
exit 0
`;
  fs.writeFileSync(path.join(bin, 'apt-get'), installer, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sudo'), installer, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
test -f "$TMUX_TEST_MARKER"
`, { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = bin;
  process.env.TMUX_TEST_MARKER = marker;
  process.env.TMUX_TEST_LOG = log;
  const taskIds = ['terminal-install-one', 'terminal-install-two'];
  for (const taskId of taskIds) {
    fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
  }
  const server = await startServer(0, { auth: 'terminal-test' });
  try {
    const missingTask = await action(server.port, { taskId: 'terminal-missing-task', operation: 'attach' });
    assert.equal(missingTask.ok, false);
    assert.match(missingTask.error, /task worktree not found/);
    assert.equal(fs.existsSync(log), false);

    const results = await Promise.all(
      taskIds.map((taskId) => action(server.port, { taskId, operation: 'attach' })),
    );
    assert.deepEqual(results.map((result) => result.ok), [true, true]);
    assert.equal(fs.existsSync(marker), true);
    const installCommands = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(installCommands.length, 2);
    assert.match(installCommands[0], /update/);
    assert.match(installCommands[1], /install -y tmux/);
  } finally {
    await server.close();
    process.env.HOME = originalHome;
    process.env.PATH = originalPath;
    if (originalMarker === undefined) delete process.env.TMUX_TEST_MARKER;
    else process.env.TMUX_TEST_MARKER = originalMarker;
    if (originalLog === undefined) delete process.env.TMUX_TEST_LOG;
    else process.env.TMUX_TEST_LOG = originalLog;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('terminal reports an actionable error when tmux cannot be installed', async (t) => {
  process.env.WEACON_INSTALL_TMUX = '1';
  t.after(() => { delete process.env.WEACON_INSTALL_TMUX; });
  const originalHome = process.env.HOME;
  const originalPath = process.env.PATH;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-terminal-no-installer-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  process.env.HOME = home;
  process.env.PATH = bin;
  const taskId = 'terminal-no-installer';
  fs.mkdirSync(path.join(home, '.weacon', 'tasks', taskId, 'worktree'), { recursive: true });
  const server = await startServer(0, { auth: 'terminal-test' });
  try {
    const result = await action(server.port, { taskId, operation: 'attach' });
    assert.equal(result.ok, false);
    assert.match(result.error, /automatic installation requires apt-get/);
  } finally {
    await server.close();
    process.env.HOME = originalHome;
    process.env.PATH = originalPath;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
