'use client';

import { useState } from 'react';
import { Alert, App, Input, Modal, Space, Typography } from 'antd';
import { withBase } from '../lib/basePath';
import type { RepoRow } from './DevboxRepoSection';

interface Props {
  agentId: string;
  repo: RepoRow;
  repos: RepoRow[];
  onClose: () => void;
  onSaved: () => void;
  onBusyChange: (busy: boolean) => void;
}

export function RenameRepoModal({ agentId, repo, repos, onClose, onSaved, onBusyChange }: Props) {
  const { message } = App.useApp();
  const oldPath = repo.path ?? '';
  const folderName = oldPath.split('/').pop() ?? repo.name;
  const [name, setName] = useState(folderName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newName = name.trim();
  const invalid = !newName || newName === '.' || newName === '..' || /[/\\\0]/.test(newName)
    ? '请输入有效的目录名称，不能包含路径分隔符'
    : repos.some((item) => item.name !== repo.name && item.name === newName)
      ? '该仓库名称已被使用' : null;
  const newPath = `${oldPath.slice(0, oldPath.lastIndexOf('/') + 1)}${newName}`;
  const save = async () => {
    if (saving || invalid || newName === folderName) return;
    setSaving(true);
    onBusyChange(true);
    setError(null);
    try {
      const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/repos/rename`), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: repo.name, newName }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || '目录改名失败');
      message.success(`目录已改名为 ${newName}`);
      onSaved();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
      onBusyChange(false);
    }
  };
  return (
    <Modal title="Rename 仓库目录" open onCancel={onClose} onOk={() => void save()}
      okText="保存" cancelText="取消" confirmLoading={saving} closable={!saving}
      maskClosable={!saving} keyboard={!saving} cancelButtonProps={{ disabled: saving }}
      okButtonProps={{ disabled: Boolean(invalid) || newName === folderName }}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        <Typography.Text>新的目录名称</Typography.Text>
        <Input aria-label="新的目录名称" value={name} disabled={saving} autoFocus
          status={invalid ? 'error' : undefined} onChange={(event) => setName(event.target.value)}
          onPressEnter={() => void save()} />
        {invalid && <Typography.Text type="danger">{invalid}</Typography.Text>}
        <Typography.Text code style={{ overflowWrap: 'anywhere' }}>{oldPath} → {newPath}</Typography.Text>
        <Alert type="warning" showIcon title="仅修改目录名称"
          description="保存会修改实际目录名称，并更新仓库列表。指向旧路径的软链、已有 Task 的 Git worktree 引用、脚本或终端路径可能失效，需要自行修复。不会自动更新这些引用或创建兼容软链；建议先停止相关运行任务。" />
        {error && <Alert type="error" showIcon title={error} />}
      </Space>
    </Modal>
  );
}
