import { randomUUID } from 'node:crypto';
import type { Command } from 'commander';
import { CHAT_TURN_TOKEN_HEADER } from './chat-creation-context.js';
import { chatLocalConnection, readChatText } from './chat-operations-cli.js';

type Operation = 'dispatch-orca' | 'agents' | 'plan-agent' | 'dispatch-agent' | 'list' | 'targets' | 'create' | 'send' | 'inspect' | 'receipt' | 'search';
interface Options {
  teamId: string;
  agent?: string;
  bot?: string;
  devbox?: string;
  targetVersion?: string;
  approvalVersion?: string;
  parentChat?: string;
  requirementId?: string;
  task?: string;
  fromRequest?: string;
  chat?: string;
  provider?: string;
  title?: string;
  query?: string;
  cursor?: string;
  text?: string;
  stdin?: boolean;
  requestId?: string;
  json?: boolean;
}

async function run(operation: Operation, opts: Options) {
  const orca = operation === 'dispatch-orca';
  const mutating = orca || operation === 'send' || operation === 'create' || operation === 'dispatch-agent';
  const requestId = opts.requestId ?? (mutating ? randomUUID() : undefined);
  let result: Record<string, unknown>;
  let attempted = false;
  try {
    const { url, token, turnToken } = chatLocalConnection();
    if (process.env.WEACON_TASK_CONTEXT_TOKEN !== undefined && !turnToken) {
      throw new Error('Orchestrator requires an authorized hosted Chat turn');
    }
    if (!/^\d+$/.test(opts.teamId) || !Number.isSafeInteger(Number(opts.teamId)) || Number(opts.teamId) <= 0) {
      throw new Error('--team-id must be a positive integer');
    }
    if ((operation === 'list' || operation === 'agents') && opts.cursor !== undefined && !/^\d+$/.test(opts.cursor)) throw new Error('--cursor must be a non-negative integer');
    if (orca) {
      if (!opts.bot || !/^[a-f0-9]{64}$/.test(opts.bot)) throw new Error('--bot must be an orcaBots ID from orchestrator agents');
      if ([opts.fromRequest, requestId].some(id => id !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) {
        throw new Error('--request-id and --from-request must be UUIDs');
      }
    }
    const agentConfigId = opts.agent === undefined ? undefined : Number(opts.agent);
    if (opts.agent !== undefined && (!/^\d+$/.test(opts.agent) || !Number.isSafeInteger(agentConfigId) || agentConfigId! < 1)) {
      throw new Error('--agent must be a positive integer from orchestrator agents');
    }
    const requirementId = opts.requirementId === undefined ? undefined : Number(opts.requirementId);
    if (opts.requirementId !== undefined && (!/^\d+$/.test(opts.requirementId) || !Number.isSafeInteger(requirementId) || requirementId! < 1)) {
      throw new Error('--requirement-id must be a positive integer');
    }
    const agentOperation = operation === 'dispatch-agent' || operation === 'plan-agent';
    if (opts.approvalVersion !== undefined && !/^[a-f0-9]{64}$/.test(opts.approvalVersion)) {
      throw new Error('use the --approval-version returned by orchestrator plan-agent');
    }
    const reuse = agentOperation && (opts.task !== undefined || opts.fromRequest !== undefined);
    if (reuse && (!requirementId || (opts.task !== undefined && !/^[\w-]{1,64}$/.test(opts.task))
      || (opts.fromRequest !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(opts.fromRequest)))) {
      throw new Error('existing workspace dispatch requires --requirement-id and a valid --task or --from-request UUID');
    }
    const targeted = operation === 'dispatch-agent' && (opts.devbox !== undefined || opts.parentChat !== undefined);
    if (agentOperation && ((opts.devbox === undefined) !== (opts.targetVersion === undefined)
      || (opts.targetVersion !== undefined && !/^[a-f0-9]{64}$/.test(opts.targetVersion)))) {
      throw new Error('specify --devbox and its --target-version from orchestrator agents together');
    }
    const text = orca || operation === 'send' || operation === 'dispatch-agent' ? await readChatText(opts) : undefined;
    const agentDispatch = opts.approvalVersion ? 'dispatch-agent-planned' : reuse ? 'dispatch-agent-task'
      : requirementId ? 'dispatch-agent-requirement' : targeted ? 'dispatch-agent-targeted' : operation;
    attempted = true;
    const response = await fetch(`${url}/internal/orchestrator`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`,
        ...(turnToken ? { [CHAT_TURN_TOKEN_HEADER]: turnToken } : {}) },
      body: JSON.stringify({
        teamId: Number(opts.teamId),
        // A legacy Platform must reject the operation instead of ignoring a pinned target.
        input: { operation: operation === 'dispatch-agent' ? agentDispatch : operation,
          botId: opts.bot, agentConfigId, requirementId, approvalVersion: opts.approvalVersion,
          fromRequestId: opts.fromRequest,
          devboxId: opts.devbox, targetVersion: opts.targetVersion, parentChatId: opts.parentChat, taskId: opts.task, chatId: opts.chat,
          provider: opts.provider, title: opts.title, query: opts.query, text, requestId,
          ...(opts.cursor === undefined ? {} : { cursor: operation === 'search' ? opts.cursor : Number(opts.cursor) }) },
      }),
      signal: AbortSignal.timeout(35_000),
    });
    result = await response.json() as Record<string, unknown>;
    if (!result || Array.isArray(result) || typeof result !== 'object') throw new Error('invalid broker response');
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : 'Orchestrator unavailable',
      ...(mutating ? { status: attempted ? 'unknown' : 'rejected' } : {}) };
  }
  if (requestId) result = { ...result, requestId };
  console.log(JSON.stringify(result, null, opts.json ? 0 : 2));
  if (result.ok !== true) process.exitCode = 1;
}

export function registerOrchestratorCommands(program: Command): void {
  const root = program.command('orchestrator').description('dispatch and query team resources from an Orchestrator DevBox');
  function command(operation: Operation, description: string) {
    return root.command(operation).description(description)
      .requiredOption('--team-id <id>', 'Orchestrator team ID')
      .option('--json', 'print machine-readable output')
      .action((opts: Options) => run(operation, opts));
  }
  command('list', 'list shared DevBoxes with their ~/.dot.md descriptions').option('--cursor <offset>', 'next page cursor');
  command('agents', 'list team Weacon Agents, shared DevBoxes and Orca Bots').option('--cursor <id>', 'next page cursor');
  command('dispatch-orca', 'request the registered Orca Bot owner’s approval and dispatch a task')
    .requiredOption('--bot <id>', 'connector ID from orchestrator agents orcaBots')
    .option('--requirement-id <id>', 'share the conversation with this team requirement')
    .option('--from-request <uuid>', 'continue a replied Orca dispatch in the same Bot and requirement')
    .option('--text <text>', 'task prompt').option('--stdin', 'read task prompt from stdin')
    .option('--request-id <uuid>', 'reuse the original request ID on retry');
  function agentCommand(operation: 'plan-agent' | 'dispatch-agent', description: string) {
    return command(operation, description)
      .requiredOption('--agent <id>', 'shared Agent ID from orchestrator agents')
      .option('--devbox <id>', 'pin a configured shared DevBox, without fallback')
      .option('--target-version <version>', 'targetVersion for this Agent and DevBox from orchestrator agents')
      .option('--requirement-id <id>', 'link the new workspace to this team requirement, or verify a bound Task')
      .option('--task <id>', 'open a new Agent Chat in this existing Task after approval (requires --requirement-id)')
      .option('--from-request <uuid>', 'reuse the Task of a successful Agent dispatch in the same requirement and call chain')
      .option('--parent-chat <id>', 'link to an empty Chat created on this Orchestrator DevBox via chat create');
  }
  agentCommand('plan-agent', 'preview the execution DevBox owner and approval version without creating a work order');
  agentCommand('dispatch-agent', 'request the execution DevBox owner’s approval for the Agent task')
    .option('--approval-version <version>', 'require the same DevBox and owner as orchestrator plan-agent')
    .option('--text <text>', 'task prompt').option('--stdin', 'read task prompt from stdin')
    .option('--request-id <uuid>', 'reuse the original request ID on retry');
  command('targets', 'list permitted Tasks on a shared DevBox').requiredOption('--devbox <id>', 'target DevBox ID');
  command('create', 'create an empty Chat on a permitted Task')
    .requiredOption('--devbox <id>', 'target DevBox ID').requiredOption('--task <id>', 'target Task ID')
    .requiredOption('--provider <name>', 'target AI Agent Provider')
    .option('--title <title>', 'Chat title').option('--request-id <uuid>', 'reuse the original request ID on retry');
  command('send', 'continue an authorized Chat')
    .requiredOption('--chat <id>', 'target Weacon Chat ID').option('--text <text>', 'message text')
    .option('--stdin', 'read message text from stdin').option('--request-id <uuid>', 'reuse the original request ID on retry');
  command('inspect', 'inspect an authorized Chat').requiredOption('--chat <id>', 'target Weacon Chat ID');
  command('receipt', 'query a creation or send receipt')
    .requiredOption('--request-id <uuid>', 'original request ID').option('--chat <id>', 'optional target Weacon Chat ID');
  command('search', 'search authorized Chat titles and visible messages')
    .requiredOption('--devbox <id>', 'target DevBox ID').requiredOption('--query <text>', 'literal search term')
    .option('--cursor <token>', 'next page cursor from search results');
}
