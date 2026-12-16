'use client';

import { DeleteOutlined } from '@ant-design/icons';
import { App, Button } from 'antd';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useScopedConfirm } from './agent-configs/useScopedConfirm';
import { withBase } from '../lib/basePath';

export function DeleteAgentConfigButton({ agent, dirty, disabled, onDeleted, renderTrigger, apiBase = '/api/user/agent-configs', scope = 'personal' }: {
  agent: { id: number; name: string; readonly: boolean; version?: string };
  apiBase?: string;
  scope?: 'personal' | 'team';
  dirty: boolean;
  disabled: boolean;
  onDeleted: (id: number) => void;
  renderTrigger?: (verb: string, disabled: boolean, confirmDelete: () => void) => ReactNode;
}) {
  const { message } = App.useApp();
  const confirm = useScopedConfirm();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [deleting, setDeleting] = useState(false);
  const verb = scope === 'personal' && agent.readonly ? '移除' : '删除';
  const confirmDelete = () => {
    confirm({
      title: `${verb} Agent「${agent.name}」？`,
      content: (scope === 'team' ? '删除后无法恢复。正在使用此配置的团队机器人需先解除绑定，个人机器人会自动解除绑定。' : agent.readonly
        ? '仅从你的列表移除此导入，不影响来源 Agent 和其他用户。'
        : '删除后无法恢复，分享链接和其他用户的软链导入将失效，快照副本保留。')
        + (dirty ? ' 当前未保存的修改也会丢失。' : ''),
      okText: verb,
      cancelText: '取消',
      okButtonProps: { danger: true },
      maskClosable: false,
      onOk: async () => {
        if (!alive.current) return;
        setDeleting(true);
        try {
          const response = await fetch(withBase(`${apiBase}/${agent.id}`), scope === 'team' ? { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedVersion: agent.version }) } : { method: 'DELETE' });
          const body = await response.json() as { ok?: boolean; error?: string };
          if (!response.ok || !body.ok) throw new Error(body.error || `${verb} Agent 失败`);
          if (!alive.current) return;
          onDeleted(agent.id);
          message.success(`Agent 已${verb}`);
        } catch (error) {
          message.error(error instanceof Error ? error.message : String(error));
          throw error;
        } finally {
          setDeleting(false);
        }
      },
    });
  };
  return renderTrigger ? renderTrigger(verb, disabled || deleting, confirmDelete) : (
    <Button danger icon={<DeleteOutlined />} disabled={disabled} loading={deleting} onClick={confirmDelete}>{verb}</Button>
  );
}
