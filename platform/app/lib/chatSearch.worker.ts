import { buildChatSearchDocuments } from './chatSearchDocuments';
import { searchChatDocuments } from './chatSearch';
import type { SearchWorkerRequest, SearchWorkerResponse } from './chatSearchWorkerClient';

let cache: ReturnType<typeof buildChatSearchDocuments>['cache'] = new Map();
const workerScope = self as unknown as {
  onmessage: (event: MessageEvent<SearchWorkerRequest>) => void;
  postMessage: (response: SearchWorkerResponse) => void;
};

workerScope.onmessage = ({ data }) => {
  try {
    const indexed = buildChatSearchDocuments(data.items, cache);
    cache = indexed.cache;
    const results = searchChatDocuments(indexed.documents, data.query, data.mode, new Set(data.sources))
      .map(({ id, rowKey, source, occurredAt, excerpt, excerptRanges }) => ({ id, rowKey, source, occurredAt, excerpt, excerptRanges }));
    workerScope.postMessage({ id: data.id, key: data.key, results });
  } catch {
    workerScope.postMessage({ id: data.id, key: data.key, results: [], error: '搜索内容处理失败，请关闭搜索后重试' });
  }
};
