'use client';

import { App, Tooltip } from 'antd';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, typography } from '@/theme/tokens';
import styles from './ChatSessionId.module.css';

/** The provider's native session/thread ID, independent of Shell resume support. */
export function ChatSessionId({ sessionId }: { sessionId?: string | null }) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  if (!sessionId) return null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sessionId);
      message.success('Session ID 已复制');
    } catch {
      message.error('复制失败，请检查浏览器剪贴板权限');
    }
  };

  return (
    <Tooltip
      key={sessionId}
      title={`点击复制 Session ID：${sessionId}`}
      trigger={['hover', 'focus']}
    >
      <button
        type="button"
        className={styles.id}
        aria-label={`复制 Session ID：${sessionId}`}
        onClick={() => void copy()}
        style={{ color: s.textSecondary, fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.xs }}
      >{sessionId}</button>
    </Tooltip>
  );
}
