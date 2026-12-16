import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isNewer, isStableVersion } from './npm.js';
import { ensureWeaconHome } from './singleton.js';

const exec = promisify(execFile);
const PACKAGE = '@openai/codex';
const REGISTRY = 'https://registry.npmjs.org';
const NETWORK_FLAGS = ['--registry', REGISTRY, '--prefer-online', '--fetch-retries=0', '--fetch-timeout=15000'];
const CODEX_VERSION = /^\d+\.\d+\.\d+(?:-[a-z0-9-]+(?:\.[a-z0-9-]+)*)?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i;

function codexOnPath(): string | undefined {
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex'];
  for (const directory of (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter)) {
    for (const name of names) {
      const candidate = path.resolve(directory, name);
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch { continue; }
    }
  }
}

function npmPrefixForCodex(executable: string): string {
  const prefix = path.dirname(path.dirname(executable));
  const packageBin = path.join(realpathSync(prefix), 'lib', 'node_modules', PACKAGE, 'bin', 'codex.js');
  if (executable !== path.join(prefix, 'bin', 'codex') || realpathSync(executable) !== packageBin) {
    throw new Error('Weacon 当前使用的 Codex 不是 npm 全局安装，请用原安装方式更新 Codex 后重试');
  }
  return prefix;
}

async function readCodexVersion(executable: string): Promise<string> {
  const { stdout } = await exec(executable, ['--version'], { timeout: 5_000, cwd: ensureWeaconHome() })
    .catch(() => { throw new Error('无法执行 Weacon PATH 中的 codex --version'); });
  const version = stdout.trim().replace(/^codex-cli\s+/, '');
  if (!CODEX_VERSION.test(version)) throw new Error('无法识别当前 Codex 版本，请在开发机检查 codex --version');
  return version;
}

async function verifyAppServer(executable: string, version: string): Promise<void> {
  const probeDirectory = mkdtempSync(path.join(os.tmpdir(), 'weacon-codex-check-'));
  try {
    const separateGroup = process.platform !== 'win32';
    const child = spawn(executable, ['app-server', '--stdio'], {
      cwd: probeDirectory,
      env: { ...process.env, CODEX_HOME: probeDirectory },
      detached: separateGroup,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    await new Promise<void>((resolve, reject) => {
      let failure: Error | undefined;
      let receivedResponse = false;
      let outputLength = 0;
      let pendingOutput = '';

      const fail = (reason: string) => {
        if (failure) return;
        failure = new Error(reason);
        // npm's launcher may run the native app-server as a child process.
        try {
          if (separateGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
        }
        child.stdin.destroy();
        child.stdout.destroy();
      };
      const timeout = setTimeout(() => fail(receivedResponse ? '等待 app-server 退出超时' : '等待 initialize 响应超时'), 5_000);
      child.once('close', (code, signal) => {
        clearTimeout(timeout);
        if (failure) return reject(failure);
        if (!receivedResponse || code !== 0) {
          const phase = receivedResponse ? '完成握手后异常退出' : '在返回 initialize 响应前退出';
          return reject(new Error(`app-server ${phase}（${signal ?? `退出码 ${code}`}）`));
        }
        if (!child.stdin.writableFinished) return reject(new Error('发送 initialized 通知前 app-server 已退出'));
        resolve();
      });
      // Return structured diagnostics without forwarding native output to the update receipt.
      child.on('error', (error: NodeJS.ErrnoException) => fail(`启动 app-server 失败（${error.code ?? '未知错误'}）`));
      child.stdin.on('error', (error: NodeJS.ErrnoException) => fail(`写入 app-server stdin 失败（${error.code ?? '未知错误'}）`));
      child.stdout.on('error', (error: NodeJS.ErrnoException) => fail(`读取 app-server stdout 失败（${error.code ?? '未知错误'}）`));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (failure || receivedResponse) return;
        outputLength += chunk.length;
        if (outputLength > 1024 * 1024) return fail('app-server 初始化输出超过上限');
        pendingOutput += chunk;
        let newline: number;
        while ((newline = pendingOutput.indexOf('\n')) >= 0) {
          const line = pendingOutput.slice(0, newline).trim();
          pendingOutput = pendingOutput.slice(newline + 1);
          if (!line) continue;
          let response: { id?: unknown; result?: { userAgent?: unknown }; error?: { code?: unknown } } | null;
          try { response = JSON.parse(line); }
          catch { return fail('app-server 返回了无效的 JSON'); }
          if (response?.id !== 1) continue;
          if (response.error != null) {
            const code = response.error.code;
            return fail(`app-server 拒绝 initialize${Number.isInteger(code) ? `（RPC 错误码 ${code}）` : ''}`);
          }
          const userAgent = response.result?.userAgent;
          if (typeof userAgent !== 'string') return fail('initialize 响应缺少 userAgent');
          if (!userAgent.includes(`/${version} `)) return fail('app-server 返回的版本与 codex --version 不一致');
          receivedResponse = true;
          child.stdin.end(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
          return;
        }
      });

      // Closing stdin here can cause Codex to exit before sending its reply.
      child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'weacon', title: 'Weacon', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      } }) + '\n');
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Codex ${version} 无法启动或验证 app-server：${reason}`, { cause: error });
  } finally {
    rmSync(probeDirectory, { recursive: true, force: true });
  }
}

export async function ensureCodexAppServer(): Promise<{ codexVersion: string } | { codexNotInstalled: true }> {
  const executable = codexOnPath();
  if (!executable) return { codexNotInstalled: true };
  const current = await readCodexVersion(executable);
  const latest = await exec('npm', ['view', `${PACKAGE}@latest`, 'version', ...NETWORK_FLAGS], { timeout: 15_000, cwd: ensureWeaconHome() })
    .then(({ stdout }) => stdout.trim(), () => { throw new Error('无法从 npm 获取 Codex 最新稳定版，请检查开发机网络'); });
  if (!isStableVersion(latest)) throw new Error('npm 未返回有效的 Codex 稳定版本');
  const currentRelease = current.split('+', 1)[0];
  const base = currentRelease.split('-', 1)[0];
  const needsUpdate = isNewer(latest, base) || (latest === base && currentRelease !== base);
  if (needsUpdate) {
    if (process.platform === 'win32') throw new Error('Windows 上请用原安装方式更新 Codex 后重试');
    const prefix = npmPrefixForCodex(executable);
    console.log(`[weacon-cli] updating Codex ${current} → ${latest}`);
    await exec('npm', ['install', '--global', '--prefix', prefix, `${PACKAGE}@${latest}`,
      ...NETWORK_FLAGS, '--ignore-scripts', '--no-audit', '--no-fund'], { timeout: 55_000, cwd: ensureWeaconHome() })
      .catch(() => { throw new Error(`安装 Codex ${latest} 失败，请检查开发机 npm 权限和网络`); });
  }
  const resolved = codexOnPath();
  if (resolved !== executable) throw new Error('检查期间 Weacon PATH 中的 Codex 入口发生变化');
  const version = await readCodexVersion(resolved);
  if (version !== (needsUpdate ? latest : current)) {
    throw new Error(`Weacon 实际使用的 Codex 版本校验失败（读到 ${version}）`);
  }
  await verifyAppServer(resolved, version);
  console.log(`[weacon-cli] verified Codex app-server ${version} at ${resolved}`);
  return { codexVersion: version };
}
