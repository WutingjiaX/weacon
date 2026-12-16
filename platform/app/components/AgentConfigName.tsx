'use client';

import { EditOutlined } from '@ant-design/icons';
import { App, Button, Input, Tooltip } from 'antd';
import { useRef, useState } from 'react';

interface AgentConfigNameProps {
  name: string;
  readonly: boolean;
  saving: boolean;
  onSave: (name: string) => Promise<boolean>;
  className?: string;
}

export function AgentConfigName({ name, readonly, saving, onSave, className }: AgentConfigNameProps) {
  const { message } = App.useApp();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const submitting = useRef(false);
  const cancelled = useRef(false);

  const save = async () => {
    if (cancelled.current || submitting.current || saving) return;
    const next = draft.trim();
    if (!next) { message.error('请输入 Agent 名称'); return; }
    if (next === name) { setEditing(false); return; }
    submitting.current = true;
    try {
      if (await onSave(next)) setEditing(false);
    } finally {
      submitting.current = false;
    }
  };

  return <>
    {editing && !readonly ? <Input
      autoFocus
      aria-label="Agent 名称"
      value={draft}
      maxLength={64}
      disabled={saving}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void save()}
      onPressEnter={(event) => { if (!event.nativeEvent.isComposing) event.currentTarget.blur(); }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { cancelled.current = true; setEditing(false); }
      }}
      style={{ width: 220, maxWidth: '100%', fontWeight: 600 }}
    /> : <h2 className={className}>{name}</h2>}
    {!readonly && !editing ? <Tooltip title="编辑 Agent 名称">
      <Button type="text" size="small" icon={<EditOutlined />} aria-label="编辑 Agent 名称" disabled={saving} onClick={() => {
        cancelled.current = false;
        setDraft(name);
        setEditing(true);
      }} />
    </Tooltip> : null}
  </>;
}
