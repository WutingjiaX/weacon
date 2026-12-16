import { execFile } from 'node:child_process';

const idPattern = '[A-Za-z0-9_-]{1,64}';
const chatUri = new RegExp(`^weacon-cli://chat/(${idPattern})/(${idPattern})/(${idPattern})$`);
const agentUri = /^weacon-cli:\/\/agent\/(?:personal\/([1-9]\d{0,15})|team\/([1-9]\d{0,15})\/([1-9]\d{0,15}))$/;

export function directory(selector) {
  return new Promise((resolve, reject) => {
    execFile('weacon-agent', ['chat', 'directory', '--selector', JSON.stringify(selector)], {
      timeout: 12_000, windowsHide: true, maxBuffer: 512 * 1024,
    }, (error, stdout) => {
      if (error?.code === 'ENOENT') {
        reject(new Error('当前执行环境的 PATH 中找不到 weacon-agent'));
        return;
      }
      try {
        const result = JSON.parse(stdout);
        if (!error && result?.ok === true && Array.isArray(result.items)) {
          resolve({ items: result.items, nextCursor: result.nextCursor ?? null });
          return;
        }
        if (result?.ok === false && typeof result.error === 'string') {
          reject(new Error('Weacon 无法读取此目录，请检查账号绑定和目标访问权限'));
          return;
        }
      } catch { /* A stale Agent can exit before producing JSON. */ }
      reject(new Error('Weacon 目录暂不可用，请确认本机 Agent 正在运行且已支持对话目录'));
    });
  });
}

export function targetUri(item) {
  if (item.chatId) return `weacon-cli://chat/${item.devboxId}/${item.taskId}/${item.chatId}`;
  return item.scope === 'team' ? `weacon-cli://agent/team/${item.teamId}/${item.configId}`
    : `weacon-cli://agent/personal/${item.configId}`;
}

export function resourceLink(item) {
  const label = item.chatId ? 'Chat' : item.scope === 'team' ? '团队 Agent' : '个人 Agent';
  const path = item.chatId ? [item.devboxName, item.taskName, item.name]
    : [item.scope === 'team' ? item.teamName : undefined, item.name];
  return {
    type: 'resource_link', uri: targetUri(item), name: `【${label}】 ${path.filter(Boolean).join(' / ')}`, mimeType: 'text/plain',
    description: item.chatId ? `${item.provider}${item.local ? ' · 本地对话' : ''} · ${item.chatId}` : `Weacon Agent · ${item.configId}`,
  };
}

export async function resolveTarget(uri) {
  if (typeof uri !== 'string' || uri.length > 250) return null;
  const chat = uri.match(chatUri);
  const agent = uri.match(agentUri);
  if (!chat && !agent) return null;
  const selector = chat
    ? { kind: 'chats', devboxId: chat[1], taskId: chat[2], chatId: chat[3] }
    : { kind: 'agents', configId: Number(agent[1] ?? agent[3]), ...(agent[2] ? { teamId: Number(agent[2]) } : {}) };
  const { items } = await directory(selector);
  const selected = items.find((item) => targetUri(item) === uri);
  if (!selected) return null;
  const target = chat
    ? { kind: 'chat', chatUrl: selected.chatUrl, chatId: selected.chatId, taskId: selected.taskId, devboxId: selected.devboxId }
    : { kind: 'agent', scope: selected.scope, agentId: selected.configId, ...(selected.teamId ? { teamId: selected.teamId } : {}) };
  const guide = chat ? '对话操作按 references/weacon-chat.md 执行，--chat 使用 chatUrl。' :
    `先读取 references/weacon-chat.md 的「通过 @Agent 派发」。当前用户明确委托此 Agent 做事时，调用 dispatch_mentioned_agent，uri 使用 ${uri}，text 保留本条用户指令原文。查询或编辑 Agent 配置时读取 references/agent-config.md。`;
  return {
    title: `@${selected.name}`,
    target,
    canDispatch: selected.canDispatch,
    text: `Weacon CLI 目标引用：${JSON.stringify(target)}\n使用 weacon-cli Skill 处理用户明确提出的操作。${guide} 选择只提供目标，缺少操作时先询问用户。`,
  };
}

export function dispatchAgentTask(input) {
  return new Promise((resolve, reject) => {
    const process = execFile('weacon-agent', ['chat', 'agent-task-dispatch'], {
      timeout: 12_000, windowsHide: true, maxBuffer: 512 * 1024,
    }, (error, stdout) => {
      try {
        const result = JSON.parse(stdout);
        if (!error && result?.ok === true) return resolve(result);
        if (result?.ok === false && typeof result.error === 'string') {
          const failure = new Error(result.error);
          failure.code = typeof result.code === 'string' ? result.code : undefined;
          return reject(failure);
        }
      } catch { /* An unavailable or older broker may return no JSON. */ }
      reject(new Error('无法确认派发状态，请检查 weacon-agent 版本或用原请求重试'));
    });
    process.stdin?.on('error', () => {});
    process.stdin?.end(JSON.stringify(input));
  });
}
