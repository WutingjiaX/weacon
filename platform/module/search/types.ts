export type SearchResultType = 'session' | 'task' | 'chat' | 'message' | 'schedule' | 'requirement' | 'bot' | 'file';
export type SearchType = 'all' | SearchResultType;
export type MetadataSearchType = Exclude<SearchType, 'message' | 'file'>;

export interface SearchChatContext {
  id: string;
  title: string;
  taskId: string;
  taskName: string;
  href: string;
  teamId?: number;
}

export interface SearchFieldMatch { field: string; text: string }

export interface SearchResult {
  id: string;
  type: SearchResultType;
  title: string;
  subtitle?: string;
  snippet?: string;
  href: string;
  teamId?: number;
  updatedAt?: string;
  /** Optional enrichment; existing flat-result consumers remain supported. */
  chat?: SearchChatContext;
  chats?: SearchChatContext[];
  matchedFields?: SearchFieldMatch[];
  lineNumber?: number;
  file?: { agentId: string; path: string; size: number; deviceType?: 'devbox' | 'local' };
}

export interface SearchResponse {
  results: SearchResult[];
  hasMore: boolean;
  hasMoreTypes?: SearchResultType[];
  warnings: string[];
}

export interface SearchSession {
  chatId: string;
  taskId: string;
  sessionId: string;
  provider: 'claude-code' | 'codex' | 'traex' | 'pi';
  agentId: string;
  agentName: string;
  agentVersion?: string;
  agentInstanceId?: string;
  title: string;
  taskName: string;
  href: string;
  teamId?: number;
  updatedAt?: string;
}
