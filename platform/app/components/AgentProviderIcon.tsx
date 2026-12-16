import type { CSSProperties } from 'react';
import { providerLabel, type ChatProvider } from '@/module/tasks/providers';
import { AGENT_PROVIDER_MARKS } from './agentProviderMarks';

/** Provider monograms, rendered in the surrounding text color in either theme. */
export function AgentProviderIcon({ provider, size = 16, decorative = false, className, style }: {
  provider: ChatProvider;
  size?: number;
  decorative?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const label = providerLabel(provider);
  const mark = AGENT_PROVIDER_MARKS[provider];
  return <span
    role={decorative ? undefined : 'img'}
    aria-label={decorative ? undefined : label}
    aria-hidden={decorative || undefined}
    title={decorative ? undefined : label}
    data-agent-provider={provider}
    className={className}
    style={{
      display: 'inline-block', width: size, height: size, flexShrink: 0,
      verticalAlign: '-0.125em',
      ...style,
    }}
  >
    <svg viewBox={mark.viewBox} width="100%" height="100%" fill="currentColor"
      aria-hidden="true" focusable="false" style={{ display: 'block' }}>
      {mark.paths.map((path) => <path key={path.d} d={path.d} fillRule={path.fillRule} clipRule={path.clipRule} />)}
    </svg>
  </span>;
}
