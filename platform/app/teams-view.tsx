'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApartmentOutlined,
  EditOutlined,
  PlusOutlined,
  TeamOutlined,
  UserDeleteOutlined,
} from '@ant-design/icons';
import {
  Alert,
  App,
  Avatar,
  Button,
  Card,
  Empty,
  Flex,
  Form,
  Input,
  List,
  Modal,
  Popconfirm,
  Select,
  Skeleton,
  Space,
  Tag,
  Typography,
} from 'antd';
import type { TeamDetail, TeamMember, TeamRole, TeamSummary, TeamUserOption } from '@/module/teams/types';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { teamApi } from './lib/teamApi';

const { Paragraph, Text, Title } = Typography;

const ROLE_LABEL: Record<TeamRole, string> = {
  admin: '管理员',
  member: '成员',
  observer: '观察者',
};

export default function TeamsView() {
  useShellHeader({ title: '团队空间' }, []);
  return <TeamManagementContent />;
}

export function TeamManagementContent() {
  const teamSpace = useTeamSpace();

  if (!teamSpace.user || teamSpace.loading) {
    return <Skeleton active paragraph={{ rows: 5 }} />;
  }
  if (teamSpace.scope.kind === 'personal' || !teamSpace.selectedTeam) {
    return <PersonalTeamLanding teams={teamSpace.teams} onSelect={teamSpace.selectScope} />;
  }
  return (
    <TeamDetailPanel
      key={teamSpace.selectedTeam.id}
      summary={teamSpace.selectedTeam}
      currentUserId={teamSpace.user.id}
      onChanged={teamSpace.refreshTeams}
      onArchived={() => teamSpace.selectScope({ kind: 'personal' })}
    />
  );
}

function PersonalTeamLanding({
  teams,
  onSelect,
}: {
  teams: TeamSummary[];
  onSelect: (scope: { kind: 'team'; teamId: number }) => void;
}) {
  const activeTeams = teams.filter((team) => !team.archived_at);
  if (!activeTeams.length) {
    return (
      <Card>
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="还没有加入团队，请从左下角头像上方的空间菜单新建团队"
        />
      </Card>
    );
  }
  return (
    <Flex vertical gap={16}>
      <div>
        <Title level={4} style={{ marginBottom: 4 }}>
          我的团队
        </Title>
        <Text type="secondary">选择一个团队查看成员与空间设置；开发机和任务仍保持个人归属。</Text>
      </div>
      <List
        grid={{ gutter: 16, xs: 1, sm: 2, lg: 3 }}
        dataSource={activeTeams}
        renderItem={(team) => (
          <List.Item>
            <Card hoverable onClick={() => onSelect({ kind: 'team', teamId: team.id })}>
              <Card.Meta
                avatar={<Avatar icon={<TeamOutlined />} />}
                title={team.name}
                description={
                  <Flex vertical gap={8}>
                    <Text type="secondary" ellipsis>
                      {team.description || '暂无描述'}
                    </Text>
                    <Space>
                      <Tag>{ROLE_LABEL[team.my_role]}</Tag>
                      <Text type="secondary">{team.member_count} 位成员</Text>
                    </Space>
                  </Flex>
                }
              />
            </Card>
          </List.Item>
        )}
      />
    </Flex>
  );
}

function TeamDetailPanel({
  summary,
  currentUserId,
  onChanged,
  onArchived,
}: {
  summary: TeamSummary;
  currentUserId: string;
  onChanged: () => Promise<void>;
  onArchived: () => void;
}) {
  const { message } = App.useApp();
  const [detail, setDetail] = useState<TeamDetail | null>(null);
  const [error, setError] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setError('');
    try {
      setDetail(await teamApi.detail(summary.id));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  }, [summary.id]);

  useEffect(() => void reload(), [reload]);

  const mutate = async (operation: () => Promise<unknown>, success: string) => {
    setBusy(true);
    try {
      await operation();
      await Promise.all([reload(), onChanged()]);
      message.success(success);
      return true;
    } catch (mutationError) {
      message.error(mutationError instanceof Error ? mutationError.message : String(mutationError));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (error) return <Alert type="error" showIcon message="团队加载失败" description={error} />;
  if (!detail) return <Skeleton active paragraph={{ rows: 6 }} />;

  const canManage = detail.team.my_role === 'admin' && !detail.team.archived_at;
  const archive = async () => {
    setBusy(true);
    try {
      await teamApi.archive(detail.team.id);
      await onChanged();
      onArchived();
      message.success('团队已归档');
    } catch (archiveError) {
      message.error(archiveError instanceof Error ? archiveError.message : String(archiveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Flex vertical gap={16}>
      <Card>
        <Flex justify="space-between" align="flex-start" gap={16} wrap>
          <Space align="start" size={14}>
            <Avatar size={44} icon={<ApartmentOutlined />} />
            <div>
              <Space>
                <Title level={4} style={{ margin: 0 }}>
                  {detail.team.name}
                </Title>
                <Tag>{ROLE_LABEL[detail.team.my_role]}</Tag>
                {detail.team.archived_at && <Tag color="default">已归档</Tag>}
              </Space>
              <Paragraph type="secondary" style={{ margin: '6px 0 0', maxWidth: 640 }}>
                {detail.team.description || '暂无描述'}
              </Paragraph>
            </div>
          </Space>
          {canManage && (
            <Space>
              <Button icon={<EditOutlined />} onClick={() => setEditOpen(true)}>
                编辑
              </Button>
              <Popconfirm
                title="归档团队"
                description="归档后成员仍可查看历史信息，但不能继续修改。"
                okText="归档"
                cancelText="取消"
                onConfirm={() => void archive()}
              >
                <Button danger loading={busy}>
                  归档
                </Button>
              </Popconfirm>
            </Space>
          )}
        </Flex>
      </Card>

      <Card
        title={`成员（${detail.members.length}）`}
        extra={
          canManage ? (
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setAddOpen(true)}>
              添加成员
            </Button>
          ) : null
        }
      >
        <List
          dataSource={detail.members}
          renderItem={(member) => (
            <MemberRow
              member={member}
              currentUserId={currentUserId}
              canManage={canManage}
              busy={busy}
              onRole={(role) =>
                void mutate(() => teamApi.setRole(detail.team.id, member.user_id, role), '成员角色已更新')
              }
              onRemove={() =>
                void mutate(
                  () => teamApi.removeMember(detail.team.id, member.user_id),
                  member.user_id === currentUserId ? '已退出团队' : '成员已移除',
                )
              }
            />
          )}
        />
      </Card>

      <EditTeamModal
        open={editOpen}
        team={detail.team}
        busy={busy}
        onClose={() => setEditOpen(false)}
        onSave={(values) =>
          void mutate(() => teamApi.update(detail.team.id, values), '团队信息已更新').then((ok) => {
            if (ok) setEditOpen(false);
          })
        }
      />
      <AddMembersModal
        open={addOpen}
        teamId={detail.team.id}
        busy={busy}
        onClose={() => setAddOpen(false)}
        onAdded={() => {
          setAddOpen(false);
          void Promise.all([reload(), onChanged()]);
        }}
      />
    </Flex>
  );
}

function MemberRow({
  member,
  currentUserId,
  canManage,
  busy,
  onRole,
  onRemove,
}: {
  member: TeamMember;
  currentUserId: string;
  canManage: boolean;
  busy: boolean;
  onRole: (role: TeamRole) => void;
  onRemove: () => void;
}) {
  const label = member.name || member.username || member.email || member.user_id;
  const canRemove = canManage || member.user_id === currentUserId;
  return (
    <List.Item
      actions={[
        canManage ? (
          <Select<TeamRole>
            key="role"
            size="small"
            value={member.role}
            disabled={busy}
            style={{ width: 100 }}
            options={Object.entries(ROLE_LABEL).map(([value, label]) => ({ value: value as TeamRole, label }))}
            onChange={onRole}
          />
        ) : (
          <Tag key="role">{ROLE_LABEL[member.role]}</Tag>
        ),
        canRemove ? (
          <Popconfirm
            key="remove"
            title={member.user_id === currentUserId ? '退出团队？' : '移除该成员？'}
            okText="确认"
            cancelText="取消"
            onConfirm={onRemove}
          >
            <Button type="text" danger icon={<UserDeleteOutlined />} disabled={busy}>
              {member.user_id === currentUserId ? '退出' : '移除'}
            </Button>
          </Popconfirm>
        ) : null,
      ].filter(Boolean)}
    >
      <List.Item.Meta
        avatar={<Avatar src={member.avatar}>{label.trim().charAt(0).toUpperCase()}</Avatar>}
        title={
          <Space>
            <Text strong>{label}</Text>
            {member.user_id === currentUserId && <Tag>我</Tag>}
          </Space>
        }
        description={member.email || member.username || member.user_id}
      />
    </List.Item>
  );
}

function EditTeamModal({
  open,
  team,
  busy,
  onClose,
  onSave,
}: {
  open: boolean;
  team: TeamSummary;
  busy: boolean;
  onClose: () => void;
  onSave: (values: { name: string; description: string | null }) => void;
}) {
  const [form] = Form.useForm<{ name: string; description?: string }>();
  useEffect(() => {
    if (open) form.setFieldsValue({ name: team.name, description: team.description || '' });
  }, [open, team, form]);
  return (
    <Modal
      title="编辑团队"
      open={open}
      confirmLoading={busy}
      okText="保存"
      cancelText="取消"
      onCancel={onClose}
      onOk={() => void form.validateFields().then((values) => onSave({ ...values, description: values.description || null }))}
    >
      <Form form={form} layout="vertical" requiredMark={false}>
        <Form.Item name="name" label="团队名称" rules={[{ required: true }, { max: 128 }]}>
          <Input />
        </Form.Item>
        <Form.Item name="description" label="描述" rules={[{ max: 512 }]}>
          <Input.TextArea rows={3} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function AddMembersModal({
  open,
  teamId,
  busy,
  onClose,
  onAdded,
}: {
  open: boolean;
  teamId: number;
  busy: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const { message } = App.useApp();
  const [selected, setSelected] = useState<string[]>([]);
  const [role, setRole] = useState<TeamRole>('member');
  const [options, setOptions] = useState<TeamUserOption[]>([]);
  const [searching, setSearching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    setSelected([]);
    setRole('member');
    setOptions([]);
  }, [open]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const search = (value: string) => {
    if (timer.current) clearTimeout(timer.current);
    if (value.trim().length < 2) {
      setOptions([]);
      return;
    }
    timer.current = setTimeout(() => {
      setSearching(true);
      void teamApi
        .searchUsers(value)
        .then(setOptions)
        .finally(() => setSearching(false));
    }, 250);
  };

  const submit = async () => {
    if (!selected.length) return;
    setSubmitting(true);
    try {
      await teamApi.addMembers(teamId, selected, role);
      message.success('成员已添加');
      onAdded();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const selectOptions = useMemo(
    () =>
      options.map((user) => ({
        value: user.sso_id,
        label: user.name || user.username || user.email || user.sso_id,
      })),
    [options],
  );

  return (
    <Modal
      title="添加成员"
      open={open}
      okText="添加"
      cancelText="取消"
      okButtonProps={{ disabled: !selected.length }}
      confirmLoading={submitting || busy}
      onCancel={onClose}
      onOk={() => void submit()}
    >
      <Flex vertical gap={16}>
        <Text type="secondary">只能添加已经登录过 Devbox Platform 的用户。</Text>
        <Select
          mode="multiple"
          showSearch
          filterOption={false}
          loading={searching}
          value={selected}
          options={selectOptions}
          placeholder="输入姓名、邮箱或用户名（至少 2 个字符）"
          onSearch={search}
          onChange={setSelected}
          style={{ width: '100%' }}
        />
        <Select<TeamRole>
          value={role}
          onChange={setRole}
          options={Object.entries(ROLE_LABEL).map(([value, label]) => ({ value: value as TeamRole, label }))}
          style={{ width: 160 }}
        />
      </Flex>
    </Modal>
  );
}
