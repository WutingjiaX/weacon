import type { CSSProperties } from 'react';
import { providerLabel, type ChatProvider } from '@/module/tasks/providers';
import { AgentProviderIcon } from './AgentProviderIcon';

export function WeaconAgentRobot({ size = 16 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" style={{ display: 'block' }}>
    <path d="M12 7V4H9M3.4 12v3m17.2-3v3M8 7h8a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3Z"
      fill="none" stroke="currentColor" strokeWidth="1.95" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="9.3" cy="13" r="1.35" fill="currentColor" />
    <circle cx="14.7" cy="13" r="1.35" fill="currentColor" />
  </svg>;
}

export function AgentChatIcon({ provider, surface, style }: { provider: ChatProvider; surface: string; style?: CSSProperties }) {
  const label = `Agent 对话 · ${providerLabel(provider)}`;
  return <span role="img" aria-label={label} title={label}
    style={{ position: 'relative', display: 'inline-block', width: 20, height: 20, flexShrink: 0, ...style }}>
    <WeaconAgentRobot size={15.2} />
    <span aria-hidden="true" style={{ position: 'absolute', right: -0.7, bottom: -0.7, borderRadius: '50%',
      width: 11, height: 11, display: 'grid', placeItems: 'center', background: surface, boxShadow: `0 0 0 0.5px ${surface}` }}>
      <AgentProviderIcon provider={provider} size={9} decorative />
    </span>
  </span>;
}
