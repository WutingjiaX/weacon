import fs from 'node:fs';
import type { Command } from 'commander';
import { BotContextClient, runBotContextDownloads } from './bot-context-client.js';

interface Options {
  json?: boolean; query?: string; since?: string; until?: string; groupId?: string; requirementId?: string;
  limit?: string; order?: string; cursor?: string; chat?: string[]; chatFile?: string; concurrency?: string;
  pattern?: string[]; match?: string; role?: string; ignoreCase?: boolean; searchId?: string; waitMs?: string; cleanup?: boolean;
  session?: string; provider?: string; snapshotId?: string;
}

async function execute(operation: 'list' | 'download' | 'grep', options: Options): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('Bot context cancelled'));
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  try {
    const client = new BotContextClient(undefined, controller.signal);
    let result: Record<string, unknown>;
    if (operation === 'list') {
      result = await client.json({ operation, query: options.query, since: options.since, until: options.until,
        groupId: options.groupId, requirementId: options.requirementId, limit: Number(options.limit), order: options.order, cursor: options.cursor });
    } else if (operation === 'grep') {
      if (options.cleanup) {
        if (!options.searchId) throw new Error('--cleanup requires --search-id');
        result = await client.json({ operation: 'grep-cleanup', searchId: options.searchId });
      } else result = await client.grep({ patterns: options.pattern, match: options.match, role: options.role, ignoreCase: Boolean(options.ignoreCase),
        searchId: options.searchId, query: options.query, since: options.since, until: options.until, groupId: options.groupId,
        requirementId: options.requirementId, limit: Number(options.limit), order: options.order, cursor: options.cursor }, Number(options.waitMs));
      if (!options.cleanup && ['failed', 'cancelled'].includes(String(result.status))) process.exitCode = 1;
    } else {
      const ids = [...options.chat ?? []];
      if (options.chatFile) {
        if ((await fs.promises.stat(options.chatFile)).size > 1024 * 1024) throw new Error('chat-file must be at most 1 MiB');
        ids.push(...(await fs.promises.readFile(options.chatFile, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/)
          .map((line) => line.trim()).filter((line) => line && !line.startsWith('#')));
      }
      result = await runBotContextDownloads(client, ids, Number(options.concurrency), { sessionId: options.session, provider: options.provider, snapshotId: options.snapshotId });
      if (result.failed) process.exitCode = 1;
    }
    console.log(JSON.stringify(result, null, options.json ? undefined : 2));
    if (controller.signal.aborted) process.exitCode = 130;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`[weacon-agent] ${message}`);
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
}

export function registerBotContextCommands(program: Command): void {
  const command = program.command('bot-context').description('recall the current Bot’s group Chat history');
  command.command('grep').description('search authorized native message bodies before selecting sessions to download')
    .option('--pattern <text>', 'literal body pattern, repeat up to 8 times', (value: string, previous: string[]) => [...previous, value], [])
    .option('--match <any|all>', 'all matches must occur in the same message body', 'any')
    .option('--role <role>', 'visible (user/assistant), user, assistant, tool or all', 'visible')
    .option('--ignore-case', 'case insensitive literal matching')
    .option('--query <text>', 'optional requirement/group/Chat name filter')
    .option('--group-id <id>', 'filter by Feishu group')
    .option('--requirement-id <id>', 'filter by requirement')
    .option('--since <timestamp>', 'inclusive Chat creation timestamp with timezone')
    .option('--until <timestamp>', 'exclusive Chat creation timestamp with timezone')
    .option('--order <asc|desc>', 'Chat creation order', 'desc')
    .option('--limit <n>', 'maximum snippets per page (1–100)', '20')
    .option('--cursor <cursor>', 'continue a completed page with identical search filters')
    .option('--search-id <id>', 'wait for or read an existing search')
    .option('--wait-ms <n>', 'wait before returning a running search ID (0–600000)', '120000')
    .option('--cleanup', 'cancel and remove --search-id and its retained snapshots')
    .option('--json', 'print machine-readable results')
    .action((options: Options) => execute('grep', options));
  command.command('list').description('list authorized Bot Chats without reading sessions')
    .option('--query <text>', 'match requirement/group/Chat names')
    .option('--since <timestamp>', 'inclusive creation time, ISO timestamp with timezone')
    .option('--until <timestamp>', 'exclusive creation time, ISO timestamp with timezone')
    .option('--group-id <id>', 'filter by Feishu group')
    .option('--requirement-id <id>', 'filter by requirement')
    .option('--limit <n>', 'page size (1–200)', '50')
    .option('--order <asc|desc>', 'order by Chat creation time', 'desc')
    .option('--cursor <cursor>', 'nextCursor from the previous page; keep filters unchanged')
    .option('--json', 'print machine-readable JSON')
    .action((options: Options) => execute('list', options));
  command.command('download').description('download selected native sessions into the current workspace')
    .option('--chat <id>', 'Chat ID (repeat for batch downloads)', (value: string, previous: string[]) => [...previous, value], [])
    .option('--chat-file <file>', 'one Chat ID per line; blank lines and # comments are ignored')
    .option('--session <id>', 'exact native Session ID within the current Bot scope')
    .option('--provider <provider>', 'disambiguate or verify the selected Provider')
    .option('--snapshot-id <id>', 'download the exact grep snapshot; expired snapshots fail explicitly')
    .option('--concurrency <n>', 'parallel downloads (1–8)', '3')
    .option('--json', 'print result manifest and file paths')
    .action((options: Options) => execute('download', options));
}
