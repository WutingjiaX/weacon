import { randomUUID } from 'node:crypto';
import type { Command } from 'commander';
import { CHAT_TURN_TOKEN_HEADER } from './chat-creation-context.js';
import { chatLocalConnection } from './chat-operations-cli.js';

type Operation = 'requirement-list' | 'requirement-create' | 'requirement-link-meego' | 'task-create';
interface Options {
  teamId?: string; requirementId?: string; name?: string; description?: string;
  requirementName?: string; requirementDescription?: string;
  meegoUrl?: string; associationsJson?: string; devbox?: string; featureId?: string;
  repo?: string[]; reposJson?: string; requestId?: string; json?: boolean; orchestrator?: boolean;
}

function positive(value: string | undefined, flag: string) {
  if (value === undefined) return;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return Number(value);
}

function inputFor(operation: Operation, opts: Options) {
  const teamId = positive(opts.teamId, '--team-id');
  const requirementId = positive(opts.requirementId, '--requirement-id');
  const { name, description, meegoUrl, featureId } = opts;
  if (meegoUrl !== undefined && !meegoUrl.trim()) throw new Error('--meego-url cannot be empty');
  if (operation === 'requirement-list') return { operation, teamId };
  if (operation === 'requirement-link-meego') return { operation: 'requirement-link-url', teamId, requirementId, meegoUrl };
  const associationValues = opts.associationsJson === undefined ? undefined : JSON.parse(opts.associationsJson);
  if (operation === 'requirement-create') {
    if (!meegoUrl && !name?.trim()) throw new Error('specify --name or --meego-url');
    return { operation: meegoUrl ? 'requirement-create-from-url' : operation, teamId, meegoUrl, name, description, associationValues };
  }
  if (requirementId && meegoUrl) throw new Error('choose --requirement-id or --meego-url');
  if ((requirementId || meegoUrl) && !teamId) throw new Error('linking a requirement requires --team-id');
  const { requirementName, requirementDescription } = opts;
  if (!meegoUrl && (requirementName !== undefined || requirementDescription !== undefined || associationValues !== undefined)) {
    throw new Error('requirement fields on task create require --meego-url');
  }
  if (opts.reposJson !== undefined && opts.repo) throw new Error('choose --repo or --repos-json');
  const repos = opts.reposJson !== undefined ? JSON.parse(opts.reposJson) : (opts.repo ?? []).map(value => {
    const [repo, branch, extra] = value.split(':');
    if (!repo?.trim() || !branch?.trim() || extra !== undefined) throw new Error('expected --repo name:branch');
    return { name: repo, branch };
  });
  if (!Array.isArray(repos)) throw new Error('--repos-json must be a JSON array');
  return { operation: meegoUrl ? 'task-create-from-url' : operation, teamId, devboxId: opts.devbox,
    name, description, requirementId, meegoUrl, requirementName, requirementDescription, associationValues, featureId, repos };
}

async function run(operation: Operation, opts: Options) {
  const requestId = operation === 'requirement-list' ? undefined : opts.requestId ?? randomUUID();
  let result: Record<string, unknown>;
  let attempted = false;
  try {
    const input = inputFor(operation, opts);
    const { url, token, turnToken } = chatLocalConnection(opts.orchestrator === true);
    if (opts.orchestrator && process.env.WEACON_TASK_CONTEXT_TOKEN !== undefined && !turnToken) {
      throw new Error('Orchestrator requires an authorized hosted Chat turn');
    }
    const endpoint = opts.orchestrator ? 'orchestrator' : 'workspace';
    const { teamId, ...fields } = input;
    const payload = opts.orchestrator ? { teamId, input: { ...fields, requestId } } : { ...input, requestId };
    attempted = true;
    const response = await fetch(`${url}/internal/${endpoint}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(65_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`,
        ...(turnToken && { [CHAT_TURN_TOKEN_HEADER]: turnToken }) },
      body: JSON.stringify(payload),
    });
    result = await response.json() as Record<string, unknown>;
    if (typeof result?.ok !== 'boolean' || (result.ok && !response.ok)) throw new Error('invalid workspace response');
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : 'workspace unavailable',
      ...(requestId && { status: attempted ? 'unknown' : 'rejected' }) };
  }
  console.log(JSON.stringify({ ...result, requestId }, null, opts.json ? 0 : 2));
  if (!result.ok) process.exitCode = 1;
}

export function registerWorkspaceCommands(program: Command) {
  const requirements = program.command('requirement').description('query and create Weacon team requirements');
  const team = (cmd: Command) => cmd.requiredOption('--team-id <id>', 'Weacon team ID');
  const source = (cmd: Command) => team(cmd).option('--orchestrator', 'use the authorized Orchestrator source for this team');
  const write = (cmd: Command) => cmd.option('--request-id <uuid>', 'reuse the same UUID and arguments on retry');
  const register = (cmd: Command, operation: Operation) => cmd.option('--json', 'print machine-readable output')
    .action((opts: Options) => run(operation, opts));
  register(source(requirements.command('list').description('list team requirements and linked Meego items')), 'requirement-list');
  register(write(source(requirements.command('create').description('create or reuse a Weacon requirement without querying Meego')))
    .option('--name <name>', 'requirement name, required when creating a new requirement')
    .option('--description <text>', 'manual description')
    .option('--associations-json <object>', 'team association fields as a JSON object of strings')
    .option('--meego-url <url>', 'link by Meego detail URL without API access'), 'requirement-create');
  register(write(team(requirements.command('link-meego').description('link a Meego item to an existing requirement without replacing a link')))
    .requiredOption('--requirement-id <id>', 'existing Weacon requirement')
    .requiredOption('--meego-url <url>', 'Meego work item URL'), 'requirement-link-meego');
  register(write(program.command('task').description('manage Weacon Tasks').command('create').description('create a Task and initialize its workspace'))
    .requiredOption('--name <name>', 'Task name')
    .option('--devbox <id>', 'target DevBox ID, defaults to the invoking DevBox')
    .option('--team-id <id>', 'team for requirements and managed repository settings')
    .option('--requirement-id <id>', 'link a Weacon requirement')
    .option('--meego-url <url>', 'link by Meego detail URL without API access')
    .option('--requirement-name <name>', 'Weacon requirement name for a new Meego link')
    .option('--requirement-description <text>', 'description for a new Weacon requirement')
    .option('--associations-json <object>', 'team fields for a new Weacon requirement')
    .option('--description <text>', 'Task description')
    .option('--feature-id <branch>', 'new worktree branch')
    .option('--repo <name:branch>', 'registered repository and base branch, repeatable', (v: string, prev: string[] = []) => [...prev, v])
    .option('--repos-json <array>', 'ordered array of {name,branch,targetPath?}'), 'task-create');
}
