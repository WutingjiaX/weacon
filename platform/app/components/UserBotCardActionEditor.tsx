'use client';

import { Button, Input, Select, Space } from 'antd';
import { space } from '@/theme/tokens';
import type { WorktreeWelcomeAction, WorktreeWelcomeActionType } from './userBotTypes';

const DEFAULT_LABELS: Record<WorktreeWelcomeActionType, string> = {
  new_chat: '新建对话',
  url: '打开链接',
  webhook: '调用 Webhook',
};

export function UserBotCardActionEditor({
  value = [],
  onChange,
  disabled = false,
}: {
  value?: WorktreeWelcomeAction[];
  onChange?: (value: WorktreeWelcomeAction[]) => void;
  disabled?: boolean;
}) {
  const update = (index: number, patch: Partial<WorktreeWelcomeAction>) => {
    onChange?.(value.map((action, actionIndex) => actionIndex === index ? { ...action, ...patch } : action));
  };
  return <Space direction="vertical" style={{ width: '100%' }}>
    {value.map((action, index) => <div key={`${index}:${action.type}`} style={{ display: 'grid', gridTemplateColumns: '150px minmax(120px, 0.7fr) minmax(0, 1.3fr) auto', gap: space[2], alignItems: 'start' }}>
      <Select
        disabled={disabled}
        value={action.type}
        options={[
          { value: 'new_chat', label: '新建对话' },
          { value: 'url', label: '打开 URL' },
          { value: 'webhook', label: '调用 Webhook' },
        ]}
        onChange={(type: WorktreeWelcomeActionType) => update(index, { type, label: DEFAULT_LABELS[type] })}
      />
      <Input
        disabled={disabled}
        value={action.label}
        maxLength={40}
        status={!action.label.trim() ? 'error' : undefined}
        placeholder="按钮文案"
        onChange={(event) => update(index, { label: event.target.value })}
      />
      <Input
        disabled={disabled}
        value={action.value}
        status={!action.value.trim() ? 'error' : undefined}
        placeholder={action.type === 'new_chat' ? '新 Chat 的首轮 Prompt' : action.type === 'url' ? 'HTTPS URL' : 'Webhook Target ID'}
        onChange={(event) => update(index, { value: event.target.value })}
      />
      <Button danger type="text" disabled={disabled} onClick={() => onChange?.(value.filter((_, actionIndex) => actionIndex !== index))}>删除</Button>
    </div>)}
    <Button disabled={disabled || value.length >= 5} onClick={() => onChange?.([...value, { type: 'new_chat', label: '新建对话', value: '' }])}>Add</Button>
  </Space>;
}
