import { viewImageResourcePath } from './toolResource.mjs';

function recordValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function displayClaudeValue(value) {
  if (value == null || value === '') return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value)) {
    const text = value.map((part) => {
      if (typeof part === 'string') return part;
      const item = recordValue(part);
      return typeof item.text === 'string' ? item.text : JSON.stringify(part);
    }).filter(Boolean).join('\n');
    return text || undefined;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function describeClaudeActivity(name, input) {
  const data = recordValue(input);
  const normalized = name.toLowerCase();
  const compactName = normalized.replaceAll(/[_-]/g, '');
  if (compactName.includes('resumesubagent')) {
    return {
      category: 'subagent',
      title: '续聊后台 Subagent',
      summary: String(data.subagentId ?? '').trim() || '结论稍后作为新消息回到本对话',
      detail: displayClaudeValue(data.prompt),
    };
  }
  // Weacon subagent MCP tool (mcp__weacon-subagent__dispatch_subagent). Renders as a
  // "dispatched background subagent" card; its conclusion later arrives as a new message.
  if (compactName.includes('dispatchsubagent')) {
    const prompt = displayClaudeValue(data.prompt);
    const label = String(data.label ?? '').trim();
    return {
      category: 'subagent',
      title: label || '派发后台 Subagent',
      summary: '已派发，结论稍后作为新消息回到本对话',
      detail: prompt,
    };
  }
  if (compactName === 'viewimage') {
    const resourcePath = viewImageResourcePath(name, input);
    return {
      category: 'tool',
      title: name || 'view_image',
      summary: resourcePath?.split('/').at(-1),
      detail: displayClaudeValue(input),
      resourcePath,
    };
  }
  if (normalized === 'skill') {
    const skill = String(data.skill ?? data.name ?? '').trim();
    const args = displayClaudeValue(data.args);
    return {
      category: 'skill',
      title: skill || '加载 Skill',
      summary: args,
      detail: args ? `参数\n${args}` : undefined,
    };
  }
  if (normalized === 'task' || normalized === 'agent') {
    const agent = String(data.subagent_type ?? data.agent ?? data.name ?? '').trim();
    const description = String(data.description ?? '').trim();
    const prompt = displayClaudeValue(data.prompt);
    const model = String(data.model ?? '').trim();
    return {
      category: 'subagent',
      title: description || agent || '启动子代理',
      summary: [agent, model].filter(Boolean).join(' · ') || undefined,
      detail: prompt,
    };
  }
  return {
    category: 'tool',
    title: name || '工具调用',
    detail: displayClaudeValue(input),
  };
}

export function finishClaudeActivity(activity, content, isError) {
  return {
    ...activity,
    result: displayClaudeValue(content),
    status: isError ? 'error' : 'success',
  };
}

export function failRunningClaudeActivities(messages, actionId, occurredAt) {
  return messages.map((message) => (
    message.kind === 'activity'
      && message.actionId === actionId
      && message.status === 'running'
      ? {
          ...message,
          status: 'error',
          result: message.result || '对话异常结束，未收到工具执行结果',
          occurredAt: message.occurredAt ?? occurredAt,
        }
      : message
  ));
}
