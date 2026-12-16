import type { ChatSearchMode, ChatSearchResult, ChatSearchSource } from './chatSearch';
import type { SearchListItem } from './chatSearchProjection';

/** Return excerpts only: complete messages and match arrays remain inside the Worker. */
export type ChatSearchHit = Omit<ChatSearchResult, 'text' | 'ranges'>;
export interface SearchWorkerQuery {
  key: string;
  items: SearchListItem[];
  query: string;
  mode: ChatSearchMode;
  sources: ChatSearchSource[];
}
export interface SearchWorkerRequest extends SearchWorkerQuery { id: number }
export interface SearchWorkerResponse { id: number; key: string; results: ChatSearchHit[]; error?: string }

/** One active job plus one replaceable pending job, so SSE cannot build an unbounded queue. */
export class ChatSearchWorkerClient {
  private nextId = 0;
  private latestKey = '';
  private active: SearchWorkerRequest | null = null;
  private queued: SearchWorkerRequest | null = null;
  private closed = false;
  private failure: string | null = null;

  constructor(private transport: Pick<Worker, 'postMessage' | 'terminate'>, private receive: (result: SearchWorkerResponse) => void) {}

  submit(query: SearchWorkerQuery) {
    if (this.closed) return;
    this.latestKey = query.key;
    this.queued = { ...query, id: ++this.nextId };
    if (this.failure) { this.fail(this.failure); return; }
    this.pump();
  }

  onMessage(response: SearchWorkerResponse) {
    if (this.closed || response.id !== this.active?.id) return;
    this.active = null;
    // Same-query snapshots can appear during continuous SSE, while different
    // queries/scopes never overwrite the current input's results.
    if (response.key === this.latestKey) this.receive(response);
    this.pump();
  }

  fail(error: string) {
    if (this.closed) return;
    this.failure = error;
    this.active = null;
    this.queued = null;
    this.receive({ id: this.nextId, key: this.latestKey, results: [], error });
  }

  dispose() {
    this.closed = true;
    this.queued = null;
    this.active = null;
    this.transport.terminate();
  }

  private pump() {
    if (this.closed || this.active || !this.queued) return;
    this.active = this.queued;
    this.queued = null;
    try { this.transport.postMessage(this.active); }
    catch { this.fail('搜索服务暂不可用，请关闭搜索后重试'); }
  }
}
