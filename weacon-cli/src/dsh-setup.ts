import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

export const DSH_VERSION = '0.2.2-alpha.2';
export const DSH_RUNTIME_REVISION = `${DSH_VERSION}-r2`;
const NODE_VERSION = '24.18.1';
const BUNDLED_RUNTIME = fileURLToPath(new URL('../runtime/dsh/', import.meta.url));
const exec = promisify(execFile);
export async function setupDsh(): Promise<void> {
  if (process.platform !== 'linux' && process.platform !== 'darwin') throw new Error('dsh setup currently supports Linux and macOS');
  const parent = path.join(os.homedir(), '.weacon', 'runtime', 'dsh');
  const target = path.join(parent, DSH_RUNTIME_REVISION);
  const lock = path.join(parent, 'install.lock');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const token = crypto.randomUUID();
  try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const owner = JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid: number };
    try { process.kill(owner.pid, 0); } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code === 'ESRCH') { fs.unlinkSync(lock); return await setupDsh(); }
    }
    throw new Error('另一个 dsh 安装正在运行，请稍后重试');
  }
  const staging = path.join(parent, `.install-${token}`);
  try {
    const lockfile = fs.readFileSync(path.join(BUNDLED_RUNTIME, 'package-lock.json'));
    const lockSha256 = crypto.createHash('sha256').update(lockfile).digest('hex');
    if (fs.existsSync(path.join(target, 'manifest.json'))) {
      const saved = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8')) as { lockSha256?: string };
      if (saved.lockSha256 !== lockSha256 || crypto.createHash('sha256').update(fs.readFileSync(path.join(target, 'package-lock.json'))).digest('hex') !== lockSha256) throw new Error('已安装 dsh runtime 校验失败；请先停止 dsh 会话，保留该目录后重新安装');
      await exec(path.join(target, 'node_modules', 'node', 'bin', 'node'), ['--version']);
      console.log(`[weacon-cli] dsh ${DSH_VERSION} runtime 已就绪。`);
      return;
    }
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(BUNDLED_RUNTIME, 'package.json'), path.join(staging, 'package.json'));
    fs.writeFileSync(path.join(staging, 'package-lock.json'), lockfile, { mode: 0o600 });
    console.log(`[weacon-cli] 正在安装隔离 dsh ${DSH_VERSION} / Node ${NODE_VERSION}…`);
    await new Promise<void>((resolve, reject) => {
      const npm = spawn('npm', ['ci', '--prefix', staging, '--registry', 'https://registry.npmjs.org', '--no-audit', '--no-fund'], { stdio: 'inherit' });
      npm.once('error', reject);
      npm.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`dsh npm install failed (${code})`)));
    });
    const node = path.join(staging, 'node_modules', 'node', 'bin', 'node');
    const check = await exec(node, ['--input-type=module', '-e', "import {HarnessClient} from '@deepseek-ai/dsh-sdk-client'; if(typeof HarnessClient!=='function')process.exit(1); console.log(process.versions.node)"], { cwd: staging, timeout: 30_000 });
    if (check.stdout.trim() !== NODE_VERSION) throw new Error('隔离 Node 版本校验失败');
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify({ version: 1, revision: DSH_RUNTIME_REVISION, dshVersion: DSH_VERSION, lockSha256,
      root: target, node: path.join(target, 'node_modules', 'node', 'bin', 'node') }), { mode: 0o600 });
    // An incomplete target is preserved for diagnosis; never replace an installed runtime in use.
    if (fs.existsSync(target)) fs.renameSync(target, `${target}.incomplete-${token}`);
    fs.renameSync(staging, target);
    console.log(`[weacon-cli] dsh runtime 就绪：${target}`);
    console.log('[weacon-cli] 凭据及模型使用 ~/.dsh/cordis.patch.yml 原生配置；未改变默认 Node 或其他 Provider。');
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    try { if (JSON.parse(fs.readFileSync(lock, 'utf8')).token === token) fs.unlinkSync(lock); } catch { /* retain any replacement lock */ }
  }
}
