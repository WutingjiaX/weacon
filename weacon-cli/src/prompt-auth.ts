import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

// Avoid putting the binding key in the command line, shell history or npm logs.
export async function promptAuth(): Promise<string> {
  process.stderr.write('Paste device key (hidden): ');
  const input = process.stdin;
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const lines = createInterface({ input, output: muted, terminal: Boolean(input.isTTY) });
  try {
    lines.once('SIGINT', () => lines.close());
    for await (const line of lines) {
      const key = line.trim();
      if (!/^[a-zA-Z0-9_-]{32}$/.test(key)) throw new Error('Invalid device key');
      return key;
    }
    throw new Error('No device key supplied');
  } finally {
    lines.close();
    input.pause();
    process.stderr.write('\n');
  }
}
