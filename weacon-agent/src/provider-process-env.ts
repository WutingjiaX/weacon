import os from 'node:os';
import path from 'node:path';

/**
 * Include the standard per-user binary directory for provider CLIs.
 *
 * weacon-cli is a long-lived daemon, so installers that update shell rc files
 * cannot change its already-captured PATH. TraeX's official installer places
 * the executable in ~/.local/bin; normalize that location here instead of
 * relying on a particular interactive shell to source the installer change.
 */
export function withUserLocalBin(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = env.HOME || os.homedir();
  const localBin = path.join(home, '.local', 'bin');
  const entries = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const normalizedPath = entries.includes(localBin)
    ? entries.join(path.delimiter)
    : [localBin, ...entries].join(path.delimiter);
  return { ...env, HOME: home, PATH: normalizedPath };
}
