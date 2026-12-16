import type { ChatCompletionSummary, NotificationRow } from '../../module/notifications/registry';
import { withBase } from './basePath';
import { groupDevboxChats } from './devboxChatGroups';

export interface NotificationSnapshot {
  items: NotificationRow[];
  unread: number;
  throughId: number;
  chatCompletions: ChatCompletionSummary[];
  loaded: boolean;
}

type ReadRequest = { ids: number[] } | { all: true; throughId: number } | { chatId: string; throughId: number };

/** One owner-scoped store for the bell and the task hierarchy, including request ordering. */
export class NotificationStore {
  private snapshot: NotificationSnapshot = { items: [], unread: 0, throughId: 0, chatCompletions: [], loaded: false };
  private readonly initialSnapshot = this.snapshot;
  private listeners = new Set<() => void>();
  private version = 0;
  private pendingWrites = 0;
  private writes: Promise<void> = Promise.resolve();
  private pendingChats = new Map<string, Promise<void>>();
  private refreshRequest: Promise<void> | null = null;
  private request: typeof fetch;

  constructor(request: typeof fetch = fetch, private onRead: () => void = () => {}) {
    // Window.fetch rejects a store instance as its receiver ("Illegal invocation").
    this.request = (input, init) => request(input, init);
  }

  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => this.initialSnapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(body: Omit<NotificationSnapshot, 'loaded'>) {
    this.snapshot = { items: body.items, unread: Number(body.unread), throughId: Number(body.throughId ?? 0), chatCompletions: body.chatCompletions, loaded: true };
    for (const listener of this.listeners) listener();
  }

  refresh = (): Promise<void> => {
    // Writes return their own snapshot. Do not race a read against an in-flight write.
    if (this.pendingWrites) return Promise.resolve();
    // Poll/focus/broadcast triggers share one GET, even when it takes longer than the poll interval.
    if (this.refreshRequest) return this.refreshRequest;
    const version = ++this.version;
    const request = (async () => {
      try {
        const response = await this.request(withBase('/api/notifications'), { cache: 'no-store' });
        if (!response.ok) return;
        const body = await response.json();
        if (body.ok && version === this.version) this.publish({ ...body, chatCompletions: body.chatCompletions ?? [] });
      } catch {
        // Keep the last successful state; polling/foreground refresh retries later.
      }
    })().finally(() => {
      if (this.refreshRequest === request) this.refreshRequest = null;
    });
    this.refreshRequest = request;
    return request;
  };

  private read(body: ReadRequest): Promise<void> {
    this.pendingWrites++;
    ++this.version; // Invalidate GETs started before this acknowledgement.
    this.refreshRequest = null; // A stale GET must not block refreshing after the write settles.
    const write = this.writes.then(async () => {
      try {
        const response = await this.request(withBase('/api/notifications/read'), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.error || '标记已读失败');
        ++this.version;
        this.publish({ ...result, chatCompletions: result.chatCompletions ?? [] });
        this.onRead();
      } finally {
        this.pendingWrites--;
      }
    });
    this.writes = write.catch(() => {});
    return write;
  }

  markRead = (ids: number[]) => this.read({ ids });

  markAllRead = () => {
    // The watermark comes from ALL unread notifications, including older items outside the bell.
    const throughId = this.snapshot.throughId;
    return throughId > 0 ? this.read({ all: true, throughId }) : Promise.resolve();
  };

  markChatRead = (chatId: string, throughId: number) => {
    const key = `${chatId}:${throughId}`;
    const pending = this.pendingChats.get(key);
    if (pending) return pending;
    const write = this.read({ chatId, throughId }).finally(() => { this.pendingChats.delete(key); });
    this.pendingChats.set(key, write);
    return write;
  };
}

/** Parents are derived from the complete summary, never the loaded/expanded children. */
export function completionLocations(rows: ChatCompletionSummary[]) {
  const byAgent = groupDevboxChats(rows);
  return {
    byAgent,
    chatIds: new Set(rows.map((row) => row.chatId)),
    taskIds: new Set(rows.map((row) => row.taskId)),
    agentIds: new Set(byAgent.keys()),
    requirementIds: new Set(rows.flatMap((row) => row.requirementId == null ? [] : [row.requirementId])),
  };
}
