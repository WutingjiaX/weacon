import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { withUserLocalBin } from '../provider-process-env.js';
const run = promisify(execFile);
const cache = new Map<string, Promise<{ steering: boolean; attribution: boolean }>>();
/** Probe the installed protocol, not merely the presence of app-server. */
export function supportsNativeSteering(command: 'codex' | 'traex'): Promise<boolean> {
  return probeProtocol(command).then((result) => result.steering);
}
export function supportsNativeMessageAttribution(command: 'codex' | 'traex'): Promise<boolean> {
  return probeProtocol(command).then((result) => result.attribution);
}
function probeProtocol(command: 'codex' | 'traex'): Promise<{ steering: boolean; attribution: boolean }> {
  let probe = cache.get(command);
  if (!probe) {
    probe = (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-steer-protocol-'));
      try {
        await run(command, ['app-server', 'generate-ts', '--out', dir], { timeout: 15_000, maxBuffer: 1024 * 1024, env: withUserLocalBin(process.env) });
        const read = (name: string) => {
          const file = [path.join(dir, 'v2', `${name}.ts`), path.join(dir, `${name}.ts`)].find((candidate) => fs.existsSync(candidate));
          return file ? fs.readFileSync(file, 'utf8') : '';
        };
        const steer = read('TurnSteerParams');
        return {
          steering: ['threadId', 'expectedTurnId', 'input'].every((field) => steer.includes(field)),
          attribution: command === 'codex' && steer.includes('clientUserMessageId') && read('TurnStartParams').includes('clientUserMessageId') && read('ThreadItem').includes('clientId'),
        };
      } catch { return { steering: false, attribution: false }; }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    })();
    cache.set(command, probe);
  }
  return probe;
}
