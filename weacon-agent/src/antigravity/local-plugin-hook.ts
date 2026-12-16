import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readLocalControl } from '../local-control.js';
import { LOCAL_AGENT_TOOL_REFERENCE, LOCAL_AGENT_TOOLS } from '../local-chats/tool-context.js';
import { antigravityTranscriptPath } from '../local-chats/native-antigravity.js';
import type { HookRecord } from '../local-chats/locator.js';
import { enqueueLocalObservation, homeRegistrations } from '../local-chats/store.js';

const PROVIDER = 'antigravity';
const inputLimit = 1024 * 1024;

async function run() {
  if (process.env.WEACON_MANAGED_SESSION === '1' || process.env.WEACON_TASK_CONTEXT_TOKEN) return;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const raw of process.stdin) {
    const chunk = Buffer.from(raw);
    size += chunk.length;
    if (size > inputLimit) return;
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  const statusLine = ['--weacon-status-line', '--weacon-title'].includes(process.argv[2] ?? '');
  if (statusLine && (payload.agent_state !== 'idle' || payload.tool_confirmation_pending === true
    || (typeof payload.task_count === 'number' && payload.task_count > 0))) return;
  const { cwd } = payload;
  const conversationId = statusLine ? payload.conversation_id : payload.conversationId;
  const transcriptPath = statusLine ? payload.transcript_path : payload.transcriptPath;
  const hookEventName = statusLine ? 'NativeUpdate' : payload.hookEventName;
  const providerHome = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const control = readLocalControl();
  if (typeof conversationId !== 'string' || typeof transcriptPath !== 'string'
    || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return;
  const realHome = fs.realpathSync(providerHome);
  const expected = antigravityTranscriptPath(realHome, conversationId);
  const reported = path.normalize(transcriptPath);
  // CLI status/title payloads can give the App's path for the active CLI conversation.
  // Accept that exact alias only for these payloads and use the registered CLI root below.
  const statusAlias = statusLine && antigravityTranscriptPath(path.join(os.homedir(), '.gemini', 'antigravity'), conversationId);
  if (!expected || (reported !== expected && reported !== antigravityTranscriptPath(providerHome, conversationId) && reported !== statusAlias)) return;
  const registration = homeRegistrations().find((entry) => entry.provider === PROVIDER && entry.providerHome === providerHome
    && entry.realHome === realHome && (!control?.bindingFingerprint || entry.bindingFingerprint === control.bindingFingerprint));
  if (!registration) return;
  const fields = { provider: PROVIDER, providerHome, bindingFingerprint: registration.bindingFingerprint, sessionId: conversationId,
    cwd, transcriptPath: expected } as const;
  const post = (endpoint: string, body: unknown) => fetch(`${control!.url}/internal/local-chats/${endpoint}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(500),
    headers: { authorization: `Bearer ${control!.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (hookEventName === 'PreToolUse') {
    if (!control?.bindingFingerprint) return;
    const call = payload.toolCall as { name?: unknown; id?: unknown; args?: unknown } | null;
    const argument = call?.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args as Record<string, unknown> : {};
    const lazy = call?.name === 'call_mcp_tool';
    if (lazy && (typeof argument.ServerName !== 'string' || !/^(weacon[-_]local[-_]terminal_)?weacon_local_agent$/.test(argument.ServerName))) return;
    const action = lazy ? argument.ToolName : typeof call?.name === 'string'
      ? /^mcp_weacon[-_]local[-_]terminal_weacon_local_agent_(list|start|status|read)$/.exec(call.name)?.[1] : undefined;
    if (!action || !LOCAL_AGENT_TOOLS.includes(action as typeof LOCAL_AGENT_TOOLS[number]) || typeof call?.id !== 'string') return;
    const inner: unknown = lazy && typeof argument.Arguments === 'string' ? JSON.parse(argument.Arguments) : lazy ? argument.Arguments : argument;
    const args = inner && typeof inner === 'object' && !Array.isArray(inner) ? { ...inner as Record<string, unknown> } : {};
    delete args[LOCAL_AGENT_TOOL_REFERENCE];
    const response = await post('tool-attestation', { ...fields, tool: action, callId: call.id, arguments: args, observedAt: Date.now() });
    const result = await response.json() as { ok?: boolean; toolReference?: string };
    if (response.ok && result.ok && typeof result.toolReference === 'string') {
      // Antigravity's allow defers to native permission policy. The local broker
      // still validates this one-use call reference, including the original args.
      const reference = { [LOCAL_AGENT_TOOL_REFERENCE]: result.toolReference };
      const rewritten = { ...args, ...reference };
      const overwrite = lazy ? { Arguments: typeof argument.Arguments === 'string' ? JSON.stringify(rewritten) : rewritten } : reference;
      console.log(JSON.stringify({ decision: 'allow', overwrite }));
    }
    return;
  }
  if (hookEventName !== 'SessionStart' && hookEventName !== 'PreInvocation' && hookEventName !== 'PostInvocation'
    && hookEventName !== 'Stop' && !(statusLine && hookEventName === 'NativeUpdate')) return;
  const record: HookRecord = { ...fields, providerHomeKey: registration.providerHomeKey, eventId: randomUUID(), event: hookEventName,
    observedAt: new Date().toISOString() };
  if (statusLine) record.antigravity = { kind: 'native-idle' };
  if ((hookEventName === 'PreInvocation' || hookEventName === 'PostInvocation') && typeof payload.initialNumSteps === 'number'
    && Number.isSafeInteger(payload.initialNumSteps) && payload.initialNumSteps >= 0) {
    record.antigravity = { kind: 'native-invocation', initialNumSteps: payload.initialNumSteps };
  }
  if (hookEventName === 'Stop' && typeof payload.fullyIdle === 'boolean') {
    record.antigravity = { kind: 'native-stop', fullyIdle: payload.fullyIdle,
      success: payload.fullyIdle && payload.terminationReason === 'NO_TOOL_CALL' && (payload.error === undefined || payload.error === '') };
  }
  if (control?.bindingFingerprint) try {
    const response = await post('observe', record);
    await response.body?.cancel();
    if (response.status === 202 || [400, 403, 409, 422].includes(response.status)) return;
  } catch { /* Preserve the observation for the resident Agent's next queue pass. */ }
  enqueueLocalObservation(record);
}

if (process.argv[2] === '--weacon-title') process.stdout.write('Antigravity\n');
void run().catch(() => undefined);
