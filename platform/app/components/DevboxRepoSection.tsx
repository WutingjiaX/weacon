'use client';

import { CloudDownloadOutlined, CopyOutlined, DeleteOutlined, EditOutlined, PlusOutlined } from '@ant-design/icons';
import { App, Button, Popconfirm, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { space, typography } from '@/theme/tokens';

const { Text } = Typography;

export interface RepoRow {
  name: string;
  source: 'cloned' | 'linked';
  path?: string;
  remoteUrl?: string | null;
  defaultBranch: string | null;
  status: 'cloning' | 'processing' | 'ready' | 'missing' | 'invalid';
  error?: string;
}

const repoStatusDisplay: Record<RepoRow['status'], { color: string; label: string }> = {
  cloning: { color: 'processing', label: 'Clone 中' },
  processing: { color: 'processing', label: '处理中' },
  ready: { color: 'success', label: 'Ready' },
  missing: { color: 'error', label: '目录缺失' },
  invalid: { color: 'error', label: '仓库无效' },
};

interface DevboxRepoSectionProps {
  repos: RepoRow[];
  error: string | null;
  mobile: boolean;
  busy: boolean;
  deletingRepo: string | null;
  onAdd: () => void;
  onDelete: (repo: RepoRow) => void;
  onRename: (repo: RepoRow) => void;
  canRename?: boolean;
  canAdd?: boolean;
  canDelete?: boolean;
}

export function DevboxRepoSection({
  repos,
  error,
  mobile,
  busy,
  deletingRepo,
  onAdd,
  onDelete,
  onRename,
  canRename = true,
  canAdd = true,
  canDelete = true,
}: DevboxRepoSectionProps) {
  const { message } = App.useApp();

  const copyGitPath = async (repo: RepoRow) => {
    if (!repo.remoteUrl) return;
    try {
      await navigator.clipboard.writeText(repo.remoteUrl);
      message.success('Git 路径已复制');
    } catch {
      message.error('复制失败，请重试');
    }
  };

  const columns: ColumnsType<RepoRow> = [
    {
      title: '仓库',
      dataIndex: 'name',
      render: (name: string, repo) => (
        <Space size={space[2]} style={{ minWidth: 0, maxWidth: '100%' }} wrap>
          <CloudDownloadOutlined />
          <Text
            ellipsis={{ tooltip: name }}
            style={{
              maxWidth: mobile ? 'calc(100vw - 152px)' : undefined,
              fontFamily: typography.fontFamilyCode,
            }}
          >
            {name}
          </Text>
          <Tag>
            {repo.source === 'linked' ? '已关联' : 'Clone'}
          </Tag>
          <Text
            type={repo.status === 'missing' || repo.status === 'invalid' ? 'danger' : 'secondary'}
            ellipsis={{ tooltip: repo.error ?? repo.path ?? repo.remoteUrl }}
            style={{ maxWidth: mobile ? 180 : 360, fontSize: typography.fontSize.xs }}
          >
            {repo.error ?? repo.path ?? repo.remoteUrl ?? repo.defaultBranch ?? ''}
          </Text>
        </Space>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      align: 'right',
      width: 92,
      render: (status: RepoRow['status']) => {
        const display = repoStatusDisplay[status];
        return (
          <Tag color={display.color}>
            {display.label}
          </Tag>
        );
      },
    },
    {
      title: '操作',
      dataIndex: 'name',
      align: 'right',
      width: 240,
      render: (_name: string, repo) => (
        <Space size={space[1]}>
          {canRename && <Button size="small" icon={<EditOutlined />}
            disabled={busy || repo.status !== 'ready' || !repo.path}
            onClick={() => onRename(repo)}>Rename</Button>}
          <Button
            size="small"
            icon={<CopyOutlined />}
            disabled={!repo.remoteUrl}
            onClick={() => void copyGitPath(repo)}
          >
            复制
          </Button>
          {canDelete ? <Popconfirm
            title={repo.source === 'linked' ? `解除关联「${repo.name}」？` : `删除仓库「${repo.name}」？`}
            description={repo.source === 'linked'
              ? `只会从 Weacon 移除关联，不会删除原目录${repo.path ? ` ${repo.path}` : ''}。`
              : '将永久删除该开发机 ~/.weacon/repos 下的仓库目录。'}
            okText={repo.source === 'linked' ? '解除关联' : '删除'}
            okButtonProps={{ danger: true, loading: deletingRepo === repo.name }}
            cancelText="取消"
            onConfirm={() => onDelete(repo)}
            disabled={busy}
          >
            <Button
              type="text"
              danger
              size="small"
              icon={<DeleteOutlined />}
              aria-label={`${repo.source === 'linked' ? '解除关联' : '删除仓库'} ${repo.name}`}
              disabled={busy}
            />
          </Popconfirm> : null}
        </Space>
      ),
    },
  ];

  return (
    <div>
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: space[2] }}>
        <Text strong style={{ fontSize: typography.fontSize.md }}>仓库</Text>
        {canAdd ? <Button size="small" icon={<PlusOutlined />} disabled={busy} onClick={onAdd}>
          Add repo
        </Button> : null}
      </Space>
      {busy && (
        <Text type="secondary" style={{ display: 'block', marginBottom: space[2], fontSize: typography.fontSize.sm }}>
          仓库操作正在进行；完成或失败前暂不可新增仓库、更新或删除该 DevBox。
        </Text>
      )}
      {error ? (
        <Text type="danger" style={{ fontSize: typography.fontSize.sm }}>{error}</Text>
      ) : (
        <Table<RepoRow>
          rowKey="name"
          columns={columns}
          dataSource={repos}
          pagination={false}
          size="small"
          showHeader={false}
          locale={{
            emptyText: (
              <div style={{ padding: space[4] }}>
                <Text type="secondary">这台机器还没有仓库。点右上「Add repo」clone 或关联一个。</Text>
              </div>
            ),
          }}
        />
      )}
    </div>
  );
}
