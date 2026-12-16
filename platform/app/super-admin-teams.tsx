'use client';

import { useEffect, useMemo, useState } from 'react';
import type { Key } from 'react';
import {
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  StopOutlined,
  UserAddOutlined,
  UserDeleteOutlined,
} from '@ant-design/icons';
import {
  App,
  Avatar,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Skeleton,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { AdminTeamDetail, AdminTeamSummary, AdminUser } from '@/module/super-admin/types';
import type { TeamMember, TeamRole } from '@/module/teams/types';
import { fmtLocalTime } from './lib/datetime';
import { superAdminApi } from './lib/superAdminApi';

const { Text } = Typography;
const ROLE_LABEL: Record<TeamRole, string> = { admin: '管理员', member: '成员', observer: '观察者' };

interface TeamsProps {
  teams: AdminTeamSummary[];
  users: AdminUser[];
  reload: () => Promise<void>;
}

export function SuperAdminTeams({ teams, users, reload }: TeamsProps) {
  const { message } = App.useApp();
  const [details, setDetails] = useState<Record<number, AdminTeamDetail | 'loading' | 'error'>>({});
  const [expanded, setExpanded] = useState<Key[]>([]);
  const [editing, setEditing] = useState<AdminTeamSummary | 'new' | null>(null);
  const [inviting, setInviting] = useState<AdminTeamDetail | null>(null);
  const [busy, setBusy] = useState(false);

  const loadDetail = async (teamId: number) => {
    setDetails((current) => ({ ...current, [teamId]: 'loading' }));
    try {
      const detail = await superAdminApi.teamDetail(teamId);
      setDetails((current) => ({ ...current, [teamId]: detail }));
    } catch (error) {
      setDetails((current) => ({ ...current, [teamId]: 'error' }));
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const updateDetail = (detail: AdminTeamDetail) => {
    setDetails((current) => ({ ...current, [detail.team.id]: detail }));
  };

  const mutate = async (operation: () => Promise<AdminTeamDetail>, success: string) => {
    setBusy(true);
    try {
      const detail = await operation();
      updateDetail(detail);
      await reload();
      message.success(success);
      return true;
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const columns: ColumnsType<AdminTeamSummary> = [
    {
      title: '团队空间',
      key: 'team',
      render: (_, team) => (
        <span>
          <Space>
            <Text strong>{team.name}</Text>
            {team.archived_at && <Tag>已归档</Tag>}
          </Space>
          <Text type="secondary" ellipsis style={{ display: 'block', maxWidth: 420 }}>
            {team.description || '暂无描述'}
          </Text>
        </span>
      ),
    },
    { title: '成员', dataIndex: 'member_count', width: 90 },
    { title: '管理员', dataIndex: 'admin_count', width: 90 },
    { title: '创建者', dataIndex: 'created_by', width: 220, ellipsis: true },
    { title: '更新时间', dataIndex: 'updated_at', width: 180, render: fmtLocalTime },
    {
      title: '操作',
      key: 'actions',
      width: 250,
      render: (_, team) => (
        <Space>
          <Button type="link" icon={<EditOutlined />} onClick={() => setEditing(team)}>编辑</Button>
          <Popconfirm
            title={team.archived_at ? '恢复团队空间？' : '归档团队空间？'}
            description={team.archived_at ? '恢复后成员可继续使用。' : '归档后成员不能继续修改空间。'}
            okText="确认"
            cancelText="取消"
            onConfirm={() => void mutate(
              () => superAdminApi.updateTeam(team.id, { archived: !team.archived_at }),
              team.archived_at ? '团队空间已恢复' : '团队空间已归档',
            )}
          >
            <Button type="link" danger={!team.archived_at} icon={team.archived_at ? <ReloadOutlined /> : <StopOutlined />} disabled={busy}>
              {team.archived_at ? '恢复' : '归档'}
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <>
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 16 }}>
        <Text type="secondary">共 {teams.length} 个团队空间；展开任一行可查看并管理空间成员。</Text>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setEditing('new')}>新建空间</Button>
      </Space>
      <Table
        rowKey="id"
        columns={columns}
        dataSource={teams}
        pagination={{ pageSize: 15 }}
        scroll={{ x: 1050 }}
        expandable={{
          expandedRowKeys: expanded,
          onExpand: (open, team) => {
            setExpanded(open ? [team.id] : []);
            if (open) void loadDetail(team.id);
          },
          expandedRowRender: (team) => (
            <TeamMembers
              detail={details[team.id]}
              busy={busy}
              onInvite={(detail) => setInviting(detail)}
              onRole={(member, role) => void mutate(
                () => superAdminApi.setMemberRole(team.id, member.user_id, role),
                '成员角色已更新',
              )}
              onRemove={(member) => void mutate(
                () => superAdminApi.removeMember(team.id, member.user_id),
                '成员已移除',
              )}
            />
          ),
        }}
      />
      <TeamModal
        editing={editing}
        users={users}
        busy={busy}
        onClose={() => setEditing(null)}
        onSave={(operation, success) => void mutate(operation, success).then((ok) => {
          if (ok) setEditing(null);
        })}
      />
      <InviteModal
        detail={inviting}
        users={users}
        busy={busy}
        onClose={() => setInviting(null)}
        onSave={(userIds, role) => inviting && void mutate(
          () => superAdminApi.addMembers(inviting.team.id, userIds, role),
          '成员已邀请到空间',
        ).then((ok) => {
          if (ok) setInviting(null);
        })}
      />
    </>
  );
}

function TeamMembers({
  detail,
  busy,
  onInvite,
  onRole,
  onRemove,
}: {
  detail: AdminTeamDetail | 'loading' | 'error' | undefined;
  busy: boolean;
  onInvite: (detail: AdminTeamDetail) => void;
  onRole: (member: TeamMember, role: TeamRole) => void;
  onRemove: (member: TeamMember) => void;
}) {
  if (!detail || detail === 'loading') return <Skeleton active paragraph={{ rows: 3 }} />;
  if (detail === 'error') return <Empty description="成员加载失败，请收起后重试" />;
  const memberColumns: ColumnsType<TeamMember> = [
    {
      title: '成员',
      key: 'member',
      render: (_, member) => {
        const label = member.name || member.username || member.email || member.user_id;
        return <Space><Avatar src={member.avatar}>{label.charAt(0).toUpperCase()}</Avatar><span><Text strong>{label}</Text><Text type="secondary" style={{ display: 'block' }}>{member.email || member.user_id}</Text></span></Space>;
      },
    },
    {
      title: '角色',
      dataIndex: 'role',
      width: 150,
      render: (role: TeamRole, member) => (
        <Select<TeamRole>
          value={role}
          disabled={busy || Boolean(detail.team.archived_at)}
          style={{ width: 110 }}
          options={Object.entries(ROLE_LABEL).map(([value, label]) => ({ value: value as TeamRole, label }))}
          onChange={(next) => onRole(member, next)}
        />
      ),
    },
    { title: '加入时间', dataIndex: 'joined_at', width: 180, render: fmtLocalTime },
    {
      title: '操作',
      key: 'actions',
      width: 120,
      render: (_, member) => (
        <Popconfirm title="移除该成员？" okText="移除" cancelText="取消" onConfirm={() => onRemove(member)}>
          <Button type="link" danger icon={<UserDeleteOutlined />} disabled={busy || Boolean(detail.team.archived_at)}>移除</Button>
        </Popconfirm>
      ),
    },
  ];
  return (
    <>
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 12 }}>
        <Text strong>空间成员（{detail.members.length}）</Text>
        <Button icon={<UserAddOutlined />} disabled={Boolean(detail.team.archived_at)} onClick={() => onInvite(detail)}>邀请成员</Button>
      </Space>
      <Table rowKey="id" columns={memberColumns} dataSource={detail.members} pagination={false} size="small" />
    </>
  );
}

interface TeamFormValues {
  name: string;
  description?: string;
  ownerUserId: string;
}

function TeamModal({ editing, users, busy, onClose, onSave }: {
  editing: AdminTeamSummary | 'new' | null;
  users: AdminUser[];
  busy: boolean;
  onClose: () => void;
  onSave: (operation: () => Promise<AdminTeamDetail>, success: string) => void;
}) {
  const [form] = Form.useForm<TeamFormValues>();
  useEffect(() => {
    if (!editing) return;
    form.setFieldsValue(editing === 'new'
      ? { name: '', description: '', ownerUserId: undefined as unknown as string }
      : { name: editing.name, description: editing.description || '', ownerUserId: editing.created_by });
  }, [editing, form]);
  const userOptions = useMemo(() => users.map((user) => ({
    value: user.email || user.sso_id,
    label: `${user.name || user.username || user.email || user.sso_id} · ${user.email || user.sso_id}`,
  })), [users]);
  const submit = async () => {
    const values = await form.validateFields();
    if (editing === 'new') {
      onSave(() => superAdminApi.createTeam({ ...values, description: values.description || null }), '团队空间已创建');
    } else if (editing) {
      onSave(() => superAdminApi.updateTeam(editing.id, { name: values.name, description: values.description || null }), '团队空间已更新');
    }
  };
  return (
    <Modal title={editing === 'new' ? '新建团队空间' : '编辑团队空间'} open={Boolean(editing)} confirmLoading={busy} onCancel={onClose} onOk={() => void submit()}>
      <Form form={form} layout="vertical" requiredMark={false}>
        <Form.Item name="name" label="空间名称" rules={[{ required: true }, { max: 128 }]}><Input /></Form.Item>
        <Form.Item name="description" label="描述" rules={[{ max: 512 }]}><Input.TextArea rows={3} /></Form.Item>
        {editing === 'new' && <Form.Item name="ownerUserId" label="首位管理员" rules={[{ required: true }]}><Select showSearch optionFilterProp="label" options={userOptions} /></Form.Item>}
      </Form>
    </Modal>
  );
}

function InviteModal({ detail, users, busy, onClose, onSave }: {
  detail: AdminTeamDetail | null;
  users: AdminUser[];
  busy: boolean;
  onClose: () => void;
  onSave: (userIds: string[], role: TeamRole) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [role, setRole] = useState<TeamRole>('member');
  useEffect(() => { if (detail) { setSelected([]); setRole('member'); } }, [detail]);
  const memberIds = new Set(detail?.members.map((member) => member.user_id) ?? []);
  const options = users
    .filter((user) => !memberIds.has(user.sso_id) && !memberIds.has(user.email || ''))
    .map((user) => ({ value: user.email || user.sso_id, label: `${user.name || user.username || user.sso_id} · ${user.email || user.sso_id}` }));
  return (
    <Modal title={`邀请成员 · ${detail?.team.name || ''}`} open={Boolean(detail)} confirmLoading={busy} okButtonProps={{ disabled: !selected.length }} onCancel={onClose} onOk={() => onSave(selected, role)}>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Select mode="multiple" showSearch optionFilterProp="label" value={selected} options={options} placeholder="选择已注册成员" onChange={setSelected} style={{ width: '100%' }} />
        <Select<TeamRole> value={role} options={Object.entries(ROLE_LABEL).map(([value, label]) => ({ value: value as TeamRole, label }))} onChange={setRole} style={{ width: 160 }} />
      </Space>
    </Modal>
  );
}
