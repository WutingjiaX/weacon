'use client';
import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Select, Skeleton, Space, Typography } from 'antd';
import type { AdminUser } from '@/module/super-admin/types';
import type { NotifyPermissions } from '@/module/bot/notify-permissions';
import { superAdminApi } from './lib/superAdminApi';

export function SuperAdminMainBotNotify({ users }: { users: AdminUser[] }) {
  const { message } = App.useApp();
  const [permissions, setPermissions] = useState<NotifyPermissions | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setBusy(true); setError('');
    try { const next = await superAdminApi.mainBotNotifyPermissions(); setPermissions(next); setSelected(next.userIds); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function save() {
    if (!permissions) return;
    setBusy(true); setError('');
    try {
      const next = await superAdminApi.updateMainBotNotifyPermissions(selected, permissions.version);
      setPermissions(next); setSelected(next.userIds); message.success('主 Bot 通知权限已保存');
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  if (!permissions && !error) return <Skeleton active paragraph={{ rows: 3 }} />;
  const dirty = JSON.stringify([...selected].sort((a, b) => a - b)) !== JSON.stringify([...(permissions?.userIds ?? [])].sort((a, b) => a - b));
  return <Space direction="vertical" size={16} style={{ width: '100%' }}>
    <Alert type="info" showIcon message="已授权用户可通过主 Bot 向指定邮箱发送通知。"
      description="白名单控制通知发送者。未开通权限的用户请联系平台管理员；收件人无需加入白名单。移除授权后，尚未发送的通知会停止投递。" />
    {error && <Alert type="error" showIcon message={error} />}
    <Typography.Text strong>允许发送的用户（{selected.length}）</Typography.Text>
    <Select<number[]> mode="multiple" showSearch allowClear disabled={busy || !permissions} value={selected} onChange={setSelected}
      style={{ width: '100%' }} placeholder="按姓名或邮箱搜索，支持多选" optionFilterProp="label"
      options={users.map((user) => ({ value: user.id, label: `${user.name || user.username || '未命名用户'} · ${user.email || user.sso_id}` }))} />
    <Space>
      <Button type="primary" loading={busy} disabled={!permissions || !dirty} onClick={() => void save()}>保存权限</Button>
      <Button disabled={busy} onClick={() => void load()}>刷新</Button>
    </Space>
    {permissions?.updatedBy && <Typography.Text type="secondary">最近修改：{permissions.updatedBy}</Typography.Text>}
  </Space>;
}
