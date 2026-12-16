'use client';

import { Button, Flex, Typography } from 'antd';
import { CloseOutlined, HistoryOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import styles from './GlobalSearch.module.css';

export function GlobalSearchHistory({ history, onSelect, onRemove, onClear }: {
  history: string[];
  onSelect: (query: string) => void;
  onRemove: (query: string) => void;
  onClear: () => void;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  if (!history.length) return null;
  return <section aria-label="搜索记录" style={{ marginTop: space[3] }}>
    <Flex align="center" justify="space-between" style={{ marginBottom: space[1] }}>
      <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.sm }}><HistoryOutlined aria-hidden="true" /> 最近搜索</Typography.Text>
      <Button type="text" size="small" onClick={onClear}>清空记录</Button>
    </Flex>
    <div className={styles.history} style={{ gap: space[2] }}>
      {history.map((query) => <div key={query} className={styles.historyItem}
        style={{ background: s.bgHover, borderRadius: radius.sm }}>
        <Button type="text" size="small" title={query} className={styles.historyQuery}
          aria-label={`搜索：${query}`} onClick={() => onSelect(query)}>{query}</Button>
        <Button type="text" size="small" icon={<CloseOutlined aria-hidden="true" />}
          aria-label={`删除搜索记录：${query}`} onClick={() => onRemove(query)} />
      </div>)}
    </div>
  </section>;
}
