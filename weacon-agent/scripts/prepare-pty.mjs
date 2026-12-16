// Some package managers unpack the macOS prebuilt spawn helper as 0644.
// Replace the project copy atomically, without chmod on a shared store inode.
import { accessSync, constants, copyFileSync, chmodSync, existsSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

if (process.platform === 'darwin') {
  const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  for (const folder of ['build/Release', 'build/Debug', 'prebuilds/darwin-' + process.arch]) {
    const helper = join(root, folder, 'spawn-helper');
    if (!existsSync(helper)) continue;
    try { accessSync(helper, constants.X_OK); continue; } catch { /* fix the executable mode below */ }
    const temp = helper + '.' + process.pid;
    try {
      copyFileSync(helper, temp, constants.COPYFILE_EXCL);
      chmodSync(temp, 0o755);
      renameSync(temp, helper);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
