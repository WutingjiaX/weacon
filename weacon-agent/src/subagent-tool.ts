import { randomUUID } from 'node:crypto';
import { isTaskContextProvider, TASK_CONTEXT_PROVIDERS } from './task-context.js';

// A broker identity does not imply a platform Subchat adapter exists.
const SUBAGENT_PROVIDERS = TASK_CONTEXT_PROVIDERS.filter(provider => provider !== 'antigravity');

export const TOOL_NAME = 'dispatch_subagent';

export const TOOL_DEFINITION = {
  name: TOOL_NAME,
  title: 'Dispatch background subagent',
  description:
    'Dispatch a self-contained subtask to a background subagent and IMMEDIATELY return — '
    + 'this does NOT block on the subagent finishing. The subagent runs as a fresh '
    + 'conversation in the same task worktree; when it completes, its conclusion is delivered '
    + 'back into this conversation as a new user message (do not wait for it).\n\n'
    + 'Use only when the user explicitly requests dispatch_subagent. '
    + 'This tool is not a replacement for the provider\'s native subagent tools. '
    + 'Each call starts one independent background conversation; do not use for dependent '
    + 'subtasks or work whose result is required before the current reply.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description:
          'The complete, self-contained task description handed to the subagent. Must include '
          + 'all context the subagent needs (it does NOT share your conversation history). Be '
          + 'specific about the deliverable format (e.g. "return a structured summary of..."), '
          + 'the scope, and any constraints. State that the subagent should NOT modify files '
          + 'unless the parent task explicitly requires it.',
      },
      label: {
        type: 'string',
        description:
          'Short human-readable label for this subagent (shown in the conversation list and '
          + 'in the result card, e.g. "Explore frontend", "Compare approach A"). Keep it '
          + 'concise — 2–6 words.',
      },
      provider: {
        type: 'string',
        enum: SUBAGENT_PROVIDERS,
        description: 'Optional agent provider for the child conversation. Defaults to the main conversation provider. '
          + 'When different, uses the target provider default model and retains the main turn cwd and permission constraints.',
      },
    },
    required: ['prompt'],
  },
};

export const RESUME_TOOL_NAME = 'resume_subagent';
export const RESUME_TOOL_DEFINITION = {
  name: RESUME_TOOL_NAME,
  title: 'Resume background subagent',
  description: 'Continue an existing background subagent conversation with its original history. '
    + 'Use the subagentId returned by dispatch_subagent, only when the user requests continuing that subagent. '
    + 'Returns after acceptance; the new conclusion arrives asynchronously in this conversation. '
    + 'The target must belong to this main conversation and be idle. Do not retry an unknown delivery with a new requestId.',
  inputSchema: {
    type: 'object',
    properties: {
      subagentId: { type: 'string', description: 'The child Chat ID returned by dispatch_subagent.' },
      prompt: { type: 'string', description: 'The follow-up message. The subagent retains its own previous conversation history.' },
      requestId: { type: 'string', description: 'Optional UUID for retrying the same logical request. Reuse the returned requestId after a transport timeout.' },
    },
    required: ['subagentId', 'prompt'],
    additionalProperties: false,
  },
};

function toolResult(text: string, isError = false, data?: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text }], isError, ...(data ? { structuredContent: data } : {}) };
}

export async function dispatchSubagent(args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; isError: boolean }> {
  const localUrl = process.env.WEACON_AGENT_LOCAL_URL;
  const token = process.env.WEACON_TASK_CONTEXT_TOKEN;
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  const label = typeof args.label === 'string' ? args.label.trim() : '';

  if (!localUrl || !token) {
    return toolResult('Subagent dispatch is not configured in this environment.', true);
  }
  if (!prompt) {
    return toolResult('dispatch_subagent requires a non-empty "prompt".', true);
  }
  if (args.provider !== undefined && (!isTaskContextProvider(args.provider) || args.provider === 'antigravity')) {
    return toolResult(`provider must be one of: ${SUBAGENT_PROVIDERS.join(', ')}.`, true);
  }

  try {
    const res = await fetch(`${localUrl.replace(/\/$/, '')}/internal/subagents`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ prompt, label: label || undefined, provider: args.provider }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; subagentId?: string; error?: string };
    if (!res.ok || !body.ok || !body.subagentId) {
      return toolResult(`Failed to dispatch subagent: ${body.error || `HTTP ${res.status}`}`, true);
    }
    return toolResult(
      `Subagent dispatched (id: ${body.subagentId}). It is now running in the background; `
      + 'you do not need to wait for it. Its conclusion will arrive in this conversation as a new '
      + 'message when it finishes. Continue with other work or reply to the user.', false,
      { subagentId: body.subagentId, status: 'dispatched' },
    );
  } catch (err) {
    return toolResult(`Failed to reach the platform: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

export async function resumeSubagent(args: Record<string, unknown>) {
  const localUrl = process.env.WEACON_AGENT_LOCAL_URL;
  const token = process.env.WEACON_TASK_CONTEXT_TOKEN;
  const subagentId = typeof args.subagentId === 'string' ? args.subagentId.trim() : '';
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  const requestId = args.requestId === undefined ? randomUUID() : String(args.requestId).toLowerCase();
  if (!localUrl || !token) return toolResult('Subagent resume is not configured in this environment.', true);
  if (!subagentId || !prompt) return toolResult('resume_subagent requires non-empty "subagentId" and "prompt".', true);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId)) return toolResult('requestId must be a UUID.', true);
  try {
    const response = await fetch(`${localUrl.replace(/\/$/, '')}/internal/subagents/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ subagentId, prompt, requestId }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await response.json().catch(() => ({})) as { ok?: boolean; status?: string; error?: string; runId?: string };
    const data = { subagentId, requestId, runId: body.runId ?? requestId, status: body.status ?? 'unknown' };
    if (!response.ok || !body.ok) return toolResult(`Subagent resume: ${body.error || `HTTP ${response.status}`}. requestId: ${requestId}.`, true, data);
    if (data.status === 'unknown') return toolResult(`Subagent resume acceptance is unknown. Reuse requestId ${requestId} to query this request; do not start another round.`, false, data);
    return toolResult(`Subagent ${subagentId} resume status: ${data.status} (runId: ${data.runId}). `
      + 'Its result will arrive asynchronously. Continue with other work; reuse this requestId if delivery needs reconciliation.', false, data);
  } catch (error) {
    return toolResult(`Subagent resume delivery is unknown: ${String(error)}. Reuse requestId ${requestId}; do not create a new request.`, true,
      { subagentId, requestId, runId: requestId, status: 'unknown' });
  }
}
