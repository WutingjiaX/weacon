import type { Command } from 'commander';
import { runSessionDownloads, type DownloadOptions } from './download-session.js';

export function registerDownloadSession(program: Command): void {
  program.command('download-session')
    .description('download native chat sessions from Weacon URLs or exact session IDs without login')
    .option('--url <url>', 'chat URL (repeat for batch downloads)', (url: string, previous: string[]) => [...previous, url], [])
    .option('--url-file <file>', 'read one chat URL per line; ignore blank lines and # comments')
    .option('--session-id <id>', 'exact native session ID (repeat for batch downloads)', (id: string, previous: string[]) => [...previous, id], [])
    .option('-b, --weacon-url <url>', 'Platform base URL for session IDs (or WEACON_URL)')
    .option('-o, --output <dir>', 'output parent directory (default: system temporary directory)')
    .option('--concurrency <n>', 'parallel downloads', '3')
    .option('--json', 'print a JSON result manifest')
    .action(async (options: DownloadOptions) => {
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error('download cancelled'));
      process.once('SIGINT', cancel);
      process.once('SIGTERM', cancel);
      try {
        const result = await runSessionDownloads(options, controller.signal);
        if (options.json) console.log(JSON.stringify(result));
        else {
          console.log(`[weacon-agent] ${result.succeeded} succeeded, ${result.failed} failed`);
          console.log(`[weacon-agent] output: ${result.directory}`);
          for (const item of result.items) if (item.error) console.error(`[weacon-agent] ${item.url ?? item.requestedSessionId}: ${item.error}`);
        }
        process.exitCode = controller.signal.aborted ? 130 : result.failed ? 1 : 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.json) console.log(JSON.stringify({ ok: false, error: message }));
        else console.error(`[weacon-agent] ${message}`);
        process.exitCode = controller.signal.aborted ? 130 : 2;
      } finally {
        process.removeListener('SIGINT', cancel);
        process.removeListener('SIGTERM', cancel);
      }
    });
}
