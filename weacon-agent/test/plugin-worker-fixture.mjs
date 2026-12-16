import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

/** Redirect only the bundled plugin worker; all other child processes keep their real behavior. */
export function redirectPluginWorker(t, script) {
  const original = childProcess.execFile;
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    if (Array.isArray(args) && String(args[0]).endsWith('/plugin-worker.js')) {
      return original(process.execPath, [script, 'plugin', args[1], '--json', ...(args[1] === 'protocol' ? [] : ['--provider', ...args.slice(2)])], options, callback);
    }
    return original(file, args, options, callback);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
