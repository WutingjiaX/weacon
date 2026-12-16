export interface GroupMessageDetail {
  chat_id?: string;
  message_id?: string;
  thread_id?: string;
  message_app_link?: string;
  message_position?: string | number;
  thread_message_position?: string | number;
  deleted?: boolean;
}

export interface GroupMessageLink {
  kind: 'message' | 'group';
  url: string;
}

type AppLinkHost = 'applink.feishu.cn' | 'applink.larksuite.com';

const CHAT_PATH = '/client/chat/open';
const THREAD_PATH = '/client/thread/open';

function position(value: string | number | undefined): string | null {
  const normalized = String(value ?? '');
  return /^-?\d+$/.test(normalized) ? normalized : null;
}

function appLink(host: AppLinkHost, path: string, params: Record<string, string>): URL {
  const url = new URL(path, `https://${host}`);
  url.search = new URLSearchParams(params).toString();
  return url;
}

function hasOnlyParams(url: URL, allowed: string[]): boolean {
  return [...url.searchParams.keys()].every((key) => allowed.includes(key) && url.searchParams.getAll(key).length === 1);
}

function matchesIds(params: URLSearchParams, keys: string[], expectedId: string): boolean {
  const values = keys.flatMap((key) => params.getAll(key));
  return values.length > 0 && values.every((value) => value === expectedId);
}

function trustedMessageLink(input: {
  link?: string;
  host: AppLinkHost;
  chatId: string;
  threadId?: string;
  isTopic: boolean;
}): string | null {
  if (!input.link) return null;
  let url: URL;
  try {
    url = new URL(input.link);
  } catch {
    return null;
  }
  if (url.origin !== `https://${input.host}` || url.username || url.password || url.hash) return null;
  if (url.pathname === CHAT_PATH && !input.isTopic) {
    const { searchParams } = url;
    return hasOnlyParams(url, ['openChatId', 'position'])
      && searchParams.get('openChatId') === input.chatId
      && position(searchParams.get('position') ?? undefined) !== null ? url.href : null;
  }
  if (url.pathname === THREAD_PATH && input.threadId) {
    const chatKeys = ['openchatid', 'open_chat_id'];
    const threadKeys = ['openthreadid', 'open_thread_id'];
    return hasOnlyParams(url, [...chatKeys, ...threadKeys, 'thread_position'])
      && matchesIds(url.searchParams, chatKeys, input.chatId)
      && matchesIds(url.searchParams, threadKeys, input.threadId)
      && position(url.searchParams.get('thread_position') ?? undefined) !== null ? url.href : null;
  }
  if (url.pathname === '/client/message/link/open' && hasOnlyParams(url, ['token'])
    && url.searchParams.get('token')?.trim()) return url.href;
  return null;
}

/** Build a precise AppLink only from verified details for the triggering message. */
export function buildGroupMessageLink(input: {
  chatId: string;
  messageId: string;
  message?: GroupMessageDetail | null;
  chatMode?: string | null;
  expectedThreadId?: string | null;
  appLinkHost?: AppLinkHost;
}): GroupMessageLink | null {
  const { chatId, messageId, message } = input;
  if (!/^oc_[A-Za-z0-9_-]+$/.test(chatId)) return null;
  const host = input.appLinkHost === 'applink.larksuite.com' ? input.appLinkHost : 'applink.feishu.cn';
  const groupLink: GroupMessageLink = { kind: 'group', url: appLink(host, CHAT_PATH, { openChatId: chatId }).href };
  if (!message || message.deleted || !/^om_[A-Za-z0-9_-]+$/.test(messageId)
    || message.message_id !== messageId || message.chat_id !== chatId
    || (input.expectedThreadId && message.thread_id !== input.expectedThreadId)) return groupLink;

  const isTopic = input.chatMode === 'topic';
  const threadId = /^(?:omt|om)_[A-Za-z0-9_-]+$/.test(message.thread_id ?? '') ? message.thread_id : undefined;
  const provided = trustedMessageLink({ link: message.message_app_link, host, chatId, threadId, isTopic });
  if (provided) return { kind: 'message', url: provided };

  const threadPosition = position(message.thread_message_position);
  if (threadId && threadPosition !== null) {
    // The official Feishu CLI includes both parameter spellings for desktop and mobile.
    return { kind: 'message', url: appLink(host, THREAD_PATH, {
      openthreadid: threadId,
      openchatid: chatId,
      open_thread_id: threadId,
      open_chat_id: chatId,
      thread_position: threadPosition,
    }).href };
  }
  const messagePosition = position(message.message_position);
  if (!isTopic && messagePosition !== null) {
    return { kind: 'message', url: appLink(host, CHAT_PATH, { openChatId: chatId, position: messagePosition }).href };
  }
  return groupLink;
}
