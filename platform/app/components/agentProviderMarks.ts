import type { ChatProvider } from '@/module/tasks/providers';

interface AgentProviderMark {
  viewBox: string;
  paths: ReadonlyArray<{ d: string; fillRule?: 'nonzero' | 'evenodd'; clipRule?: 'nonzero' | 'evenodd' }>;
}

// Original single-color monograms shared with public/agent-icons.
export const AGENT_PROVIDER_MARKS: Record<ChatProvider, AgentProviderMark> = {
  'claude-code': { viewBox: '0 0 24 24', paths: [{ d: 'M20 4v4h-7a4 4 0 0 0 0 8h7v4h-7a8 8 0 0 1 0-16z', fillRule: 'evenodd' }] },
  'codex': { viewBox: '0 0 24 24', paths: [{ d: 'M8.5 4 11 6.8 5.8 12l5.2 5.2L8.5 20 .5 12zm7 0 8 8-8 8-2.5-2.8 5.2-5.2L13 6.8z', fillRule: 'evenodd' }] },
  'traex': { viewBox: '0 0 24 24', paths: [{ d: 'M3 4h18v4h-7v13h-4V8H3z', fillRule: 'evenodd' }] },
  'pi': { viewBox: '0 0 24 24', paths: [{ d: 'M4 3h10a6.5 6.5 0 0 1 0 13H8v5H4zm4 4v5h6a2.5 2.5 0 0 0 0-5z', fillRule: 'evenodd' }] },
  'dsh': { viewBox: '0 0 24 24', paths: [{ d: 'M4 3h8a9 9 0 0 1 0 18H4zm4 4v10h4a5 5 0 0 0 0-10z', fillRule: 'evenodd' }] },
  'antigravity': { viewBox: '0 0 24 24', paths: [{ d: 'M10 3h4l8 18h-4.5l-1.7-4H8.2l-1.7 4H2zm2 5-2.4 5.5h4.8z', fillRule: 'evenodd' }] },
};
