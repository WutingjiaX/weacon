'use client';

import { InfoCircleOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import { space, typography } from '@/theme/tokens';

export function ChatPromptOriginal({ text }: { text: string }) {
  return (
    <Tooltip
      placement="top"
      trigger={['hover', 'focus']}
      destroyOnHidden
      styles={{ root: { maxWidth: 'min(680px, calc(100vw - 32px))' } }}
      title={(
        <div style={{
          maxHeight: 'min(420px, calc(50vh - 48px))', overflow: 'auto', padding: space[1], whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere', fontSize: typography.fontSize.xs, lineHeight: 1.6,
        }}>
          {text}
        </div>
      )}
    >
      <Button
        type="text"
        size="small"
        aria-label="查看原始提示词"
        icon={<InfoCircleOutlined aria-hidden />}
        style={{ flexShrink: 0, fontSize: typography.fontSize.xs }}
      />
    </Tooltip>
  );
}
