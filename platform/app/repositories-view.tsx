'use client';

import { useEffect, useState } from 'react';
import {
  DeleteOutlined,
  GithubOutlined,
  PlusOutlined,
} from '@ant-design/icons';
import {
  App,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Skeleton,
  Space,
  Typography,
} from 'antd';
import type { TeamRepositoryInput, TeamRepository } from '@/module/team-repositories';
import type { TeamScript } from '@/module/team-scripts';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { teamApi } from './lib/teamApi';
import { RepositoryConfigPanel } from './components/RepositoryConfigPanel';

const { Text } = Typography;

export default function RepositoriesView() {
  useShellHeader({ title: '脚本配置', fullBleed: true }, []);
  const { message } = App.useApp();
  const { mode } = useTheme();
  const semantic = getSemantic(mode);
  const teamSpace = useTeamSpace();
  const teamId = teamSpace.scope.kind === 'team' ? teamSpace.scope.teamId : null;
  const readOnly = teamSpace.selectedTeam?.my_role === 'observer';
  const [repositories, setRepositories] = useState<TeamRepository[]>([]);
  const [scripts, setScripts] = useState<TeamScript[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form] = Form.useForm<TeamRepositoryInput>();

  useEffect(() => {
    let active = true;
    setRepositories([]);
    setScripts([]);
    setSelectedId(null);
    if (!teamId) return () => { active = false; };
    setLoading(true);
    void Promise.all([teamApi.listRepositories(teamId), teamApi.listScripts(teamId)])
      .then(([rows, teamScripts]) => {
        if (active) {
          setRepositories(rows);
          setScripts(teamScripts);
          setSelectedId(rows[0]?.id ?? null);
        }
      })
      .catch((error: unknown) => {
        if (active) message.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [message, teamId]);

  const create = async () => {
    if (!teamId || readOnly) return;
    let value: TeamRepositoryInput;
    try {
      value = await form.validateFields();
    } catch {
      return;
    }
    setCreating(true);
    try {
      const created = await teamApi.createRepository(teamId, value);
      setRepositories((current) => [created, ...current]);
      setSelectedId(created.id);
      setAddOpen(false);
      form.resetFields();
      message.success('仓库已添加');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCreating(false);
    }
  };

  const remove = async (repository: TeamRepository) => {
    if (!teamId || readOnly) return;
    try {
      await teamApi.deleteRepository(teamId, repository.id);
      setRepositories((current) => {
        const remaining = current.filter((item) => item.id !== repository.id);
        if (selectedId === repository.id) setSelectedId(remaining[0]?.id ?? null);
        return remaining;
      });
      message.success('仓库已移除');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  if (!teamId || !teamSpace.selectedTeam) return null;
  const selected = repositories.find((repository) => repository.id === selectedId) ?? null;

  const saveConfig = async (repository: TeamRepository) => {
    if (readOnly) return;
    setSaving(true);
    try {
      const updated = await teamApi.updateRepositoryConfig(teamId, repository.id, {
        scriptConfig: repository.script_config,
        automationConfig: repository.automation_config,
      });
      setRepositories((current) => current.map((item) => item.id === updated.id ? updated : item));
      message.success('关联配置已保存');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <aside
        style={{
          width: 360,
          flex: '0 0 360px',
          height: '100%',
          overflowY: 'auto',
          padding: space[3],
          background: semantic.bgSider,
          borderInlineEnd: `1px solid ${semantic.borderSecondary}`,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: space[2],
            marginBottom: space[3],
          }}
        >
          <div style={{ minWidth: 0 }}>
            <Text strong ellipsis style={{ display: 'block' }}>{teamSpace.selectedTeam.name}</Text>
            <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
              {repositories.length} 个仓库
            </Text>
          </div>
          {!readOnly ? (
            <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => setAddOpen(true)}>
              添加
            </Button>
          ) : null}
        </div>

        {loading ? <Skeleton active paragraph={{ rows: 5 }} /> : repositories.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              <Text type="secondary">{readOnly ? '当前团队暂无仓库' : '暂无仓库，点击右上角添加'}</Text>
            }
            style={{ paddingBlock: space[8] }}
          />
        ) : (
          <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>
            {repositories.map((repository) => (
              <div
                key={repository.id}
                role="button"
                tabIndex={0}
                onClick={() => setSelectedId(repository.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setSelectedId(repository.id);
                  }
                }}
                className="weacon-select-card"
                data-active={selectedId === repository.id}
                style={{ display: 'flex', alignItems: 'flex-start', gap: space[2], padding: space[3] }}
              >
                <GithubOutlined style={{ marginTop: 3, color: semantic.textTertiary }} />
                <Text
                  copyable={{ text: repository.git_path }}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflowWrap: 'anywhere',
                    fontFamily: typography.fontFamilyCode,
                    fontSize: typography.fontSize.sm,
                  }}
                >
                  {repository.git_path}
                </Text>
                {!readOnly ? (
                  <Popconfirm
                    title="确定移除这个脚本配置吗？"
                    okText="移除"
                    cancelText="取消"
                    onConfirm={() => void remove(repository)}
                  >
                    <Button
                      danger
                      type="text"
                      size="small"
                      aria-label="移除仓库"
                      icon={<DeleteOutlined />}
                      onClick={(event) => event.stopPropagation()}
                    />
                  </Popconfirm>
                ) : null}
              </div>
            ))}
          </Space>
        )}
      </aside>

      <main
        aria-label="脚本配置详情"
        style={{
          flex: 1,
          minWidth: 0,
          height: '100%',
          background: semantic.bgContainer,
        }}
      >
        {selected ? (
          <RepositoryConfigPanel
            key={selected.id}
            repository={selected}
            scripts={scripts}
            readOnly={readOnly}
            saving={saving}
            onSave={saveConfig}
          />
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
            <Empty description={<Text type="secondary">选择一个脚本配置关联项</Text>} />
          </div>
        )}
      </main>

      <Modal
        open={addOpen}
        title="添加仓库"
        okText="添加"
        cancelText="取消"
        confirmLoading={creating}
        onOk={() => void create()}
        onCancel={() => {
          setAddOpen(false);
          form.resetFields();
        }}
        destroyOnClose
      >
        <Form form={form} layout="vertical" requiredMark="optional" style={{ marginTop: space[3] }}>
          <Form.Item
            name="gitPath"
            label="Git 路径"
            rules={[
              { required: true, whitespace: true, message: '请输入 Git 路径' },
              { max: 1024, message: 'Git 路径不能超过 1024 字符' },
            ]}
          >
            <Input placeholder="例如：git@github.com:team/repository.git" autoFocus />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
