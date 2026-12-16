import 'server-only';
import { EventEmitter } from 'node:events';

// Weacon Platform — chat 实时事件总线（内存 pub/sub）
// ===========================================================================
// 平台层的实时链接分两跳：devbox --callback--> 平台，平台 --SSE--> 浏览器。这个
// bus 是中间的解耦点：/api/callback 收到 task-chat-send 的 callback 时把事件
// publish 进来，/api/tasks/chat/[chatId]/stream 的 SSE handler 订阅对应 chatId
// 把事件推给浏览器。
//
// 纯内存、单进程：本平台是单实例 next start（见 AGENTS.md），不做多实例广播。若
// 未来水平扩，这里换成 Redis pub/sub 即可，接口不变。用 Symbol.for 把单例钉在
// globalThis 上，避免 Next dev 的 HMR / 模块重载产生多个 emitter 导致订阅丢事件。
// ===========================================================================

/** 一条推给浏览器的 chat 事件（对应 agent 的一条 callback）。 */
export interface ChatBusEvent {
  chatId: string;
  /** Present only for legacy agents whose history still falls back to callbacks. */
  callbackId?: number;
  /** Agent delivery id, used to suppress retry duplicates without a DB row. */
  eventId?: string;
  /** Platform receive time, used for the IM-style timestamp label. */
  createdAt?: string;
  actionId?: string;
  /** 阶段：started | progress | response-ready | response-resumed | chat-done | chat-failed。 */
  stage: string;
  /** 该阶段 payload（progress 时含 stream-json event 或 stderr text + seq）。 */
  payload: unknown;
}

const KEY = Symbol.for('weacon.tasks.bus');
type Global = typeof globalThis & { [KEY]?: EventEmitter };

function bus(): EventEmitter {
  const g = globalThis as Global;
  if (!g[KEY]) {
    const em = new EventEmitter();
    // 每个 chatId 一个 SSE 连接监听自己的频道；上限放宽避免 MaxListeners 警告。
    em.setMaxListeners(0);
    g[KEY] = em;
  }
  return g[KEY]!;
}

/** 频道名：一个 chatId 一个频道。 */
function channel(chatId: string): string {
  return `chat:${chatId}`;
}

/** 发布一条 chat 事件（/api/callback 收到 task-chat-send callback 时调用）。 */
export function publishChatEvent(event: ChatBusEvent): void {
  bus().emit(channel(event.chatId), event);
}

/**
 * 订阅某个 chat 的实时事件（SSE handler 用）。返回一个取消订阅函数，连接断开时调用。
 */
export function subscribeChat(chatId: string, cb: (event: ChatBusEvent) => void): () => void {
  const ch = channel(chatId);
  bus().on(ch, cb);
  return () => {
    bus().off(ch, cb);
  };
}
