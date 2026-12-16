import 'server-only';
import type { ChatProvider } from './providers';

export interface SideChatSystemPrompt {
  available: string;
  noSession: string;
  notFound: string;
  unavailable: string;
}

/** Platform owns every word of side-chat context. The Agent only chooses the
 * local record state and substitutes {{mainSessionPath}} with a quoted path.
 * Returning null, or omitting this payload, disables side-context injection. */
export function buildSideChatSystemPrompt(provider: ChatProvider): SideChatSystemPrompt | null {
  const identity = '这是主对话旁的一个侧边对话。';
  const recordKind = provider === 'dsh' ? '记录目录' : '记录文件';
  return {
    available: [identity,
      `主对话的原生 session ${recordKind}位于：{{mainSessionPath}}。`,
      '如有必要，可以按需读取该路径下的主对话记录以了解上下文。',
    ].join('\n'),
    noSession: `${identity}\n主对话尚未生成原生 session，当前没有可读取的记录路径。`,
    notFound: `${identity}\n当前未找到主对话的原生 session 记录文件，暂无法提供可读取的记录路径。`,
    unavailable: `${identity}\n当前平台未提供主对话的原生 session 标识，暂无法定位其记录路径。`,
  };
}
