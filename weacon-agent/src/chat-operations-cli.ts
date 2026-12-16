import crypto from 'node:crypto';
import type { Command } from 'commander';
import { readLocalControl } from './local-control.js';
import { isChatMutation, MAX_CHAT_TEXT_BYTES, validateChatOperationInput, type ChatOperation } from './chat-operations.js';
import { validateChatCreationInput, type ChatCreationOperation } from './chat-creation.js';
import { CHAT_CREATION_TOKEN_ENV, CHAT_TURN_TOKEN_HEADER } from './chat-creation-context.js';

interface Options {
  chat?: string; text?: string; stdin?: boolean; requestId?: string; messageId?: string; json?: boolean;
  task?: string; devbox?: string; provider?: string; title?: string;
  agentId?: string; scope?: string; teamId?: string;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function readChatText(opts: { text?: string; stdin?: boolean }): Promise<string> {
  if ((opts.text !== undefined) === Boolean(opts.stdin)) throw new Error('specify exactly one of --text or --stdin');
  if (!opts.stdin) return opts.text!;
  if (process.stdin.isTTY) throw new Error('--stdin requires piped input');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const value of process.stdin) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    bytes += chunk.length;
    if (bytes > MAX_CHAT_TEXT_BYTES) throw new Error('text must be at most 1 MiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function agentTaskDispatch(): Promise<void> {
  if (process.stdin.isTTY) throw new Error('agent-task-dispatch requires JSON on stdin');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const value of process.stdin) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new Error('Agent task dispatch payload is too large');
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('expected a JSON object');
  const { url, token } = chatLocalConnection(false);
  const response = await fetch(`${url}/internal/chat-operations`, {
    method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, operation: 'agent-task-dispatch' }), signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json() as { ok?: boolean; error?: string };
  console.log(JSON.stringify(body));
  if (!response.ok || body.ok !== true) process.exitCode = 1;
}

export function chatLocalConnection(includeTurnToken = true): { url: string; token: string; turnToken?: string } {
  // Presence of a Task token forbids falling back to the host's wider control token.
  const inTask = process.env.WEACON_TASK_CONTEXT_TOKEN !== undefined;
  const local = inTask ? null : readLocalControl();
  const url = inTask ? process.env.WEACON_AGENT_LOCAL_URL : (process.env.WEACON_AGENT_LOCAL_URL || local?.url);
  const token = inTask ? process.env.WEACON_TASK_CONTEXT_TOKEN : local?.token;
  if (!url || !token) throw new Error(inTask ? 'invalid or unavailable Weacon Task context' : 'chat operations require a running weacon-agent');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(parsed.hostname)
    || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Weacon local broker URL must be a loopback HTTP origin');
  }
  return { url: parsed.origin, token, turnToken: inTask && includeTurnToken ? process.env[CHAT_CREATION_TOKEN_ENV] : undefined };
}

function agentRefFromOptions({ agentId, scope, teamId }: Options) {
  if (agentId === undefined && scope === undefined && teamId === undefined) return undefined;
  if (agentId === undefined) throw new Error('--scope and --team-id require --agent-id');
  const decimalId = (value: string) => /^\d+$/.test(value) ? Number(value) : NaN;
  return { scope: scope ?? 'personal', agentId: decimalId(agentId),
    ...(teamId === undefined ? {} : { teamId: decimalId(teamId) }) };
}

async function execute(operation: ChatOperation | ChatCreationOperation, opts: Options): Promise<void> {
  if (operation === 'read') {
    const { executeChatRead } = await import('./chat-read-cli.js');
    await executeChatRead(opts as Options & { chat: string; output: string }, chatLocalConnection());
    return;
  }
  const text = ['send', 'queue-add', 'steer'].includes(operation) ? await readChatText(opts) : undefined;
  const creation = operation === 'create' || operation === 'targets' || operation === 'create-receipt';
  const mutation = operation === 'create' || (!creation && isChatMutation(operation));
  const requestId = mutation ? (opts.requestId ?? crypto.randomUUID()) : opts.requestId;
  const agentRef = agentRefFromOptions(opts);
  const input = creation ? validateChatCreationInput({ operation,
    ...(opts.devbox !== undefined ? { devboxId: opts.devbox } : {}),
    ...(opts.task !== undefined ? { task: opts.task } : {}),
    ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
    ...(agentRef !== undefined ? { agentRef } : {}),
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    ...(requestId ? { requestId } : {}),
  }) : validateChatOperationInput({ operation, chat: opts.chat,
    ...(text !== undefined ? { text } : {}), ...(requestId ? { requestId } : {}),
    ...(opts.messageId ? { messageId: opts.messageId } : {}) });
  const { url, token, turnToken } = chatLocalConnection(!creation || operation === 'create');
  let body: Record<string, unknown>;
  let statusCode: number;
  try {
    const response = await fetch(`${url}/internal/chat-operations`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
        ...(turnToken ? { [CHAT_TURN_TOKEN_HEADER]: turnToken } : {}) },
      body: JSON.stringify(input), signal: AbortSignal.timeout(35_000),
    });
    statusCode = response.status;
    const value: unknown = await response.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid broker response');
    body = value as Record<string, unknown>;
  } catch {
    statusCode = 502;
    body = { ok: false, status: mutation ? 'unknown' : 'unavailable',
      error: mutation ? 'Local broker response unavailable; query the receipt before retrying'
        : 'Local broker response unavailable; retry the read operation' };
  }
  if (requestId) body = { ...body, requestId };
  if (opts.json) console.log(JSON.stringify(body));
  else {
    console.log(JSON.stringify(body, null, 2));
    if (requestId && body.ok !== true) {
      const target = opts.chat ? ` --chat ${shellQuote(opts.chat)}` : '';
      console.error(`Query receipt: weacon-agent chat receipt${target} --request-id ${requestId}`);
    }
  }
  if (statusCode < 200 || statusCode >= 300 || body.ok !== true) process.exitCode = 1;
}

export function registerChatOperationsCommands(program: Command): void {
  const chat = program.commands.find((command) => command.name() === 'chat') ?? program.command('chat').description('manage Weacon Chats');
  chat.command('unpack').description('unpack a read-only dsh bundle into a fresh private directory')
    .requiredOption('--file <path>', 'dsh-bundle-v1 NDJSON file')
    .requiredOption('-o, --output <directory>', 'parent directory for a new private batch')
    .action(async (opts: { file: string; output: string }) => {
      const { unpackDshBundle } = await import('./dsh/bundle.js');
      console.log(JSON.stringify(await unpackDshBundle(opts.file, opts.output)));
    });
  function command(parent: Command, name: string, operation: ChatOperation, description: string): Command {
    const cmd = parent.command(name).description(description)
      .requiredOption('--chat <session-id-or-url>', 'native Claude/Codex/TraeX session ID or Weacon Chat URL (legacy Chat IDs accepted)')
      .option('--json', 'print machine-readable output');
    if (isChatMutation(operation)) cmd.option('--request-id <uuid>', 'stable request UUID; reuse after network failure');
    cmd.action((opts: Options) => execute(operation, opts));
    return cmd;
  }
  function textOptions(cmd: Command): void {
    cmd.option('--text <text>', 'message text').option('--stdin', 'read message text from standard input');
  }
  command(chat, 'read', 'read', 'save the main/subchat native sessions and an index without sending a message')
    .requiredOption('-o, --output <directory>', 'explicit output directory for private session snapshots');
  textOptions(command(chat, 'send', 'send', 'continue a Chat, appending to its queue when busy'));
  textOptions(command(chat, 'steer', 'steer', 'guide the current active turn without starting a new turn'));
  command(chat, 'stop', 'stop', 'stop the current Chat run');
  command(chat, 'inspect', 'inspect', 'inspect current run state and available operations');
  chat.command('receipt').description('query an existing request without resending it')
    .option('--chat <session-id-or-url>', 'target for an existing Chat operation, omit for creation')
    .requiredOption('--request-id <uuid>', 'original request UUID')
    .option('--json', 'print machine-readable output')
    .action((opts: Options) => execute(opts.chat ? 'receipt' : 'create-receipt', opts));
  chat.command('targets').description('list DevBoxes and existing Tasks available for Chat creation')
    .option('--devbox <id>', 'filter by target DevBox ID')
    .option('--json', 'print machine-readable output')
    .action((opts: Options) => execute('targets', opts));
  chat.command('directory').description('list selectable DevBoxes, Tasks, Chats, or Weacon Agents for the bound account')
    .requiredOption('--selector <json>', 'directory selector')
    .action(async ({ selector }: { selector: string }) => {
      let parsed: unknown;
      try { parsed = JSON.parse(selector); } catch { throw new Error('--selector must be a JSON object'); }
      const { url, token } = chatLocalConnection(false);
      const response = await fetch(`${url}/internal/chat-operations`, {
        method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'directory', selector: parsed }),
        signal: AbortSignal.timeout(10_000),
      });
      const body = await response.json() as { ok?: boolean } | null;
      console.log(JSON.stringify(body));
      if (!response.ok || body?.ok !== true) process.exitCode = 1;
    });
  chat.command('agent-task-dispatch').description('dispatch an @Agent reference or query its receipt using JSON on stdin').action(agentTaskDispatch);
  chat.command('create').description('create an empty regular or Weacon Agent Chat in an existing Task')
    .option('--task <id-or-url>', 'target Task ID or URL, defaults to the current Task inside a Weacon Chat')
    .option('--devbox <id>', 'require the Task to belong to this DevBox')
    .option('--provider <name>', 'AI Agent for a regular Chat, defaults to the current Provider inside a Weacon Chat')
    .option('--agent-id <id>', 'bind a Weacon Agent and use its default Provider; omit --provider')
    .option('--scope <scope>', 'Weacon Agent scope: personal (default) or team')
    .option('--team-id <id>', 'required for a team Weacon Agent')
    .option('--title <title>', 'optional Chat title')
    .option('--request-id <uuid>', 'stable request UUID; reuse after network failure')
    .option('--json', 'print machine-readable output')
    .action((opts: Options) => execute('create', opts));
  const queue = chat.command('queue').description('manage the durable Chat message queue');
  textOptions(command(queue, 'add', 'queue-add', 'append a message to the durable queue'));
  command(queue, 'list', 'queue-list', 'list queued messages');
  command(queue, 'cancel', 'queue-cancel', 'cancel a queued message').requiredOption('--message-id <id>', 'queue message ID');
}
