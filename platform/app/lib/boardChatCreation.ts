import type { ChatProvider } from '@/module/tasks/providers';
import { CHAT_PROVIDERS } from '@/module/tasks/providers';
import { uploadChatResource, type ChatResource } from '../components/ChatResources';
import { withBase } from './basePath';

export interface BoardCreationTask {
  taskId: string;
  agentId: string;
  name: string;
  cwdPath: string;
}

export interface BoardChatAttempt {
  taskId: string;
  provider: ChatProvider;
  requestId: string;
  chatId?: string;
  createUnknown?: boolean;
  sendState?: 'accepted' | 'unknown';
  resources: Record<string, ChatResource>;
}

export interface BoardImageDraft { id: string; file: File; previewUrl: string }
export const CHAT_PROVIDER_NAMES: Record<ChatProvider, string> = { 'claude-code': 'Claude Code', codex: 'Codex', traex: 'TraeX', pi: 'Pi', dsh: 'DeepSeek Harness', antigravity: 'Antigravity' };

export async function probeBoardProviders(agentId: string) {
  const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'aiagent-capabilities' }),
  });
  const data = await response.json();
  const body = data.body ?? data;
  if (!response.ok || !data.ok || !body.ok) throw new Error(body.error || data.error || 'AI Agent 能力查询失败');
  const providers = body.result?.providers as Partial<Record<ChatProvider, { available?: boolean; composer?: { imageResources?: boolean } }>> | undefined;
  const available = CHAT_PROVIDERS.filter((provider) => providers?.[provider]?.available === true);
  if (!available.length) throw new Error('当前 DevBox 没有可用的 AI Agent');
  return available.map((provider) => ({ provider, images: providers?.[provider]?.composer?.imageResources
    ?? (provider === 'claude-code' || provider === 'codex') }));
}

/** Reuse the existing create/upload/send endpoints; never navigate or resend an uncertain turn. */
export async function createBoardChat(input: {
  task: BoardCreationTask; provider: ChatProvider; prompt: string; images: BoardImageDraft[]; attempt: BoardChatAttempt;
}): Promise<string> {
  const { task, provider, prompt, images, attempt } = input;
  if (attempt.taskId !== task.taskId || attempt.provider !== provider) throw new Error('已创建对话的 Task 和 Agent 不能变更');
  if (attempt.createUnknown || attempt.sendState === 'unknown') throw new Error('创建或发送结果待确认，请查看看板中的对话，避免重复提交。');
  if (attempt.sendState === 'accepted' && attempt.chatId) return attempt.chatId;
  if (!prompt.trim() && !images.length) throw new Error('请输入 Prompt 或添加图片');
  if (!attempt.chatId) {
    let response: Response;
    let data: { ok?: boolean; error?: string; chatId?: string };
    try {
      response = await fetch(withBase(`/api/tasks/${encodeURIComponent(task.taskId)}/chats`), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider }),
      });
      data = await response.json();
    } catch {
      attempt.createUnknown = true;
      throw new Error('创建结果暂时无法确认，请刷新看板检查，避免重复创建。');
    }
    if (!response.ok || !data.ok || !data.chatId) {
      if (response.status >= 500 || response.ok) attempt.createUnknown = true;
      throw new Error(data.error || '创建对话失败');
    }
    attempt.chatId = data.chatId;
  }
  const chatId = attempt.chatId;
  for (const image of images) {
    if (!attempt.resources[image.id]) attempt.resources[image.id] = await uploadChatResource(chatId, image.file);
  }
  let response: Response;
  let data: { ok?: boolean; error?: string; actionId?: string; body?: { error?: string } };
  try {
    response = await fetch(withBase('/api/tasks/chat/send'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId, text: prompt, cwdPath: task.cwdPath, requestId: attempt.requestId,
        resourceIds: images.map((image) => attempt.resources[image.id].resourceId) }),
    });
    data = await response.json();
  } catch {
    attempt.sendState = 'unknown';
    throw new Error('对话已创建，首条消息的发送结果待确认，请查看对话，避免重复发送。');
  }
  if (!response.ok || !data.ok) {
    if (response.status >= 500 || data.actionId || response.ok) attempt.sendState = 'unknown';
    throw new Error(data.error || data.body?.error || '首条消息发送失败');
  }
  attempt.sendState = 'accepted';
  return chatId;
}
