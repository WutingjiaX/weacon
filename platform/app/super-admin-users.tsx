'use client';

import { useEffect, useState } from 'react';
import { DeleteOutlined, EditOutlined, PlusOutlined } from '@ant-design/icons';
import { App, Avatar, Button, Form, Input, Modal, Popconfirm, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { AdminUser, AdminUserInput } from '@/module/super-admin/types';
import { fmtLocalTime } from './lib/datetime';
import { superAdminApi } from './lib/superAdminApi';

const { Text } = Typography;

export function SuperAdminUsers({ users, reload }: { users: AdminUser[]; reload: () => Promise<void> }) {
  const { message } = App.useApp();
  const [editing, setEditing] = useState<AdminUser | 'new' | null>(null);
  const [busy, setBusy] = useState(false);

  const remove = async (user: AdminUser) => {
    setBusy(true);
    try {
      await superAdminApi.deleteUser(user.id);
      await reload();
      message.success('账号已删除');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const columns: ColumnsType<AdminUser> = [
    {
      title: '成员',
      key: 'user',
      render: (_, user) => {
        const label = user.name || user.username || user.email || user.sso_id;
        return (
          <Space>
            <Avatar src={user.avatar}>{label.trim().charAt(0).toUpperCase()}</Avatar>
            <span>
              <Text strong>{label}</Text>
              <Text type="secondary" style={{ display: 'block' }}>{user.email || user.sso_id}</Text>
            </span>
          </Space>
        );
      },
    },
    { title: '用户名', dataIndex: 'username', width: 180, render: (value) => value || '—' },
    { title: '任务', dataIndex: 'task_count', width: 88, sorter: (a, b) => a.task_count - b.task_count },
    {
      title: '对话',
      dataIndex: 'chat_count',
      width: 88,
      sorter: (a, b) => a.chat_count - b.chat_count,
      defaultSortOrder: 'descend',
    },
    { title: 'Repo 引用', dataIndex: 'repo_count', width: 112, sorter: (a, b) => a.repo_count - b.repo_count },
    { title: 'DevBox', dataIndex: 'agent_count', width: 96, sorter: (a, b) => a.agent_count - b.agent_count },
    { title: '需求', dataIndex: 'requirement_count', width: 88, sorter: (a, b) => a.requirement_count - b.requirement_count },
    {
      title: '团队空间',
      dataIndex: 'team_count',
      width: 110,
      sorter: (a, b) => a.team_count - b.team_count,
      render: (count: number) => <Tag>{count}</Tag>,
    },
    { title: '注册时间', dataIndex: 'created_at', width: 180, render: fmtLocalTime },
    {
      title: '操作',
      key: 'actions',
      width: 190,
      render: (_, user) => (
        <Space onClick={(event) => event.stopPropagation()}>
          <Button type="link" icon={<EditOutlined />} onClick={() => setEditing(user)}>编辑</Button>
          <Popconfirm
            title="删除账号？"
            description="有关联数据的账号会被服务端拒绝删除。"
            okText="删除"
            cancelText="取消"
            onConfirm={() => void remove(user)}
          >
            <Button type="link" danger icon={<DeleteOutlined />} disabled={busy}>删除</Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <>
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 16 }}>
        <Text type="secondary">共 {users.length} 位已注册成员；手动新增的账号可在首次 SSO 登录后自动补全资料。</Text>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setEditing('new')}>新增成员</Button>
      </Space>
      <Table
        rowKey="id"
        columns={columns}
        dataSource={users}
        pagination={{ pageSize: 20 }}
        scroll={{ x: 1320 }}
      />
      <UserModal editing={editing} busy={busy} onClose={() => setEditing(null)} onSaved={reload} setBusy={setBusy} />
    </>
  );
}

function UserModal({
  editing,
  busy,
  onClose,
  onSaved,
  setBusy,
}: {
  editing: AdminUser | 'new' | null;
  busy: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
  setBusy: (busy: boolean) => void;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm<AdminUserInput>();
  useEffect(() => {
    if (!editing) return;
    form.setFieldsValue(
      editing === 'new'
        ? { email: '', name: '', username: '', avatar: '' }
        : { email: editing.email || editing.sso_id, name: editing.name, username: editing.username, avatar: editing.avatar },
    );
  }, [editing, form]);

  const submit = async () => {
    const values = await form.validateFields();
    setBusy(true);
    try {
      if (editing === 'new') await superAdminApi.createUser(values);
      else if (editing) await superAdminApi.updateUser(editing.id, values);
      await onSaved();
      message.success(editing === 'new' ? '成员已新增' : '成员资料已更新');
      onClose();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={editing === 'new' ? '新增成员' : '编辑成员'} open={Boolean(editing)} confirmLoading={busy} onCancel={onClose} onOk={() => void submit()}>
      <Form form={form} layout="vertical" requiredMark={false}>
        <Form.Item name="email" label="企业邮箱" rules={[{ required: true, type: 'email' }]}>
          <Input disabled={editing !== 'new'} />
        </Form.Item>
        <Form.Item name="name" label="姓名" rules={[{ max: 255 }]}><Input /></Form.Item>
        <Form.Item name="username" label="用户名" rules={[{ max: 255 }]}><Input /></Form.Item>
        <Form.Item name="avatar" label="头像 URL" rules={[{ max: 1024 }]}><Input /></Form.Item>
      </Form>
    </Modal>
  );
}
