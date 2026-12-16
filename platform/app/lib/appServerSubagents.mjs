function stringField(item, ...keys) {
  for (const key of keys) {
    const value = item?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function statusOf(status, modern = false) {
  if (status && typeof status === 'object') return statusOf(status.status, modern);
  if (modern && status === 'pendingInit') return 'running';
  if (modern && ['errored', 'shutdown', 'notFound'].includes(status)) return 'failed';
  if (['running', 'inProgress', 'pending'].includes(status)) return 'running';
  if (['error', 'failed', 'stopped', 'interrupted'].includes(status)) return 'failed';
  if (['success', 'completed', 'idle'].includes(status)) return 'completed';
  return undefined;
}

function spawnLabel(item) {
  const direct = stringField(item, 'task_name', 'taskName', 'description', 'label');
  if (direct) return direct;
  const input = item?.input;
  try {
    const parsed = typeof input === 'string' ? JSON.parse(input) : input;
    if (parsed && typeof parsed === 'object') {
      return stringField(parsed, 'task_name', 'taskName', 'description', 'label');
    }
  } catch {
    // Encrypted/redacted collaboration arguments are intentionally opaque.
  }
  return undefined;
}

function selectProviderSubagents(messages, provider, parentRunning, isSpawnTool) {
  const readStatus = (status) => statusOf(status, provider === 'codex');
  const subagents = new Map();
  const byThread = new Map();

  for (const message of messages) {
    if (message.category !== 'subagent') continue;
    const item = message.sourceItem;
    const tool = stringField(item, 'tool', 'name') ?? '';
    const threadId = stringField(item, 'newThreadId', 'new_thread_id', 'receiverThreadId', 'receiver_thread_id', 'agentId', 'agent_id')
      ?? (provider === 'codex' && Array.isArray(item?.receiverThreadIds) ? item.receiverThreadIds.find((id) => typeof id === 'string' && id) : undefined);
    if (isSpawnTool(tool)) {
      const prompt = provider === 'codex'
        ? stringField(item, 'prompt') ?? spawnLabel(item)
        : stringField(item, 'description', 'task', 'prompt', 'agentName', 'agent_name');
      const subagent = {
        key: `${provider}:${message.key}`,
        name: prompt ?? threadId ?? `${provider === 'codex' ? 'Codex' : 'TraeX'} Subagent`,
        status: readStatus(item?.agentStatus) ?? readStatus(item?.agent_status)
          ?? (provider === 'codex' ? (message.status === 'error' ? 'failed' : 'running') : readStatus(message.status)) ?? 'running',
        summary: threadId,
        // message.detail can contain encrypted spawn arguments. It is useful
        // for generic tool diagnostics but must never masquerade as a child
        // agent's answer when no child events were restored.
        detail: provider === 'codex' ? undefined : message.detail,
        threadId,
        activities: [],
      };
      if (provider !== 'codex' && subagent.status === 'completed' && parentRunning) subagent.status = 'running';
      subagents.set(message.key, subagent);
      if (threadId) byThread.set(threadId, subagent);
      continue;
    }
    if (!threadId) continue;
    const target = byThread.get(threadId);
    const nextStatus = readStatus(item?.agentStatus) ?? readStatus(item?.agent_status);
    if (target && nextStatus) target.status = nextStatus;
  }

  for (const message of messages) {
    const states = provider === 'codex' ? message.sourceItem?.agentsStates : undefined;
    if (states && typeof states === 'object') {
      for (const [id, state] of Object.entries(states)) {
        const agent = byThread.get(id);
        if (!agent || !state || typeof state !== 'object') continue;
        agent.status = readStatus(state.status) ?? agent.status;
        if (typeof state.message === 'string' && state.message.trim()) agent.result = state.message;
      }
    }
    if (!message.threadId) continue;
    const target = byThread.get(message.threadId);
    if (!target) continue;
    if (message.kind === 'thread-status') {
      const nextStatus = readStatus(message.status);
      if (nextStatus) target.status = nextStatus;
    } else if (message.kind === 'assistant' && message.text) {
      target.activities.push({ key: message.key, kind: 'message', text: message.text });
    } else if (message.kind === 'activity' && message.category === 'subagent') {
      const nested = subagents.get(message.key);
      if (nested && nested !== target) target.activities.push({ key: message.key, kind: 'subagent', subagent: nested });
    } else if (message.kind === 'activity') {
      target.activities.push({
        key: message.key,
        kind: 'tool',
        title: message.title,
        text: message.detail ?? message.summary ?? message.title ?? '工具调用',
      });
    }
  }

  const result = [...subagents.values()];
  for (const subagent of result) {
    if (provider !== 'codex' && !parentRunning && subagent.status === 'running') subagent.status = 'completed';
    if (subagent.result && !subagent.activities.some((activity) => activity.kind === 'message' && activity.text === subagent.result)) {
      subagent.activities.push({ key: `${subagent.key}:result`, kind: 'message', text: subagent.result });
    }
  }
  return result;
}

export function selectCodexSubagents(messages, parentRunning = false) {
  return selectProviderSubagents(messages, 'codex', parentRunning, (tool) => tool === 'spawn_agent' || tool === 'spawnAgent');
}

export function selectTraexSubagents(messages, parentRunning = false) {
  return selectProviderSubagents(
    messages,
    'traex',
    parentRunning,
    (tool) => /^(spawn_agent|create_agent|delegate_task|task)$/i.test(tool),
  );
}
