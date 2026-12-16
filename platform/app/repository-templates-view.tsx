'use client';

import { useEffect, useRef, useState } from 'react';
import {
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  FileTextOutlined,
  PlusOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import CodeMirror from '@uiw/react-codemirror';
import {
  Alert,
  App,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Skeleton,
  Space,
  Typography,
} from 'antd';
import type {
  RepositoryTemplate,
  RepositoryTemplateInput,
  RepositoryTemplateRepo,
} from '@/module/repository-templates';
import { repositoryDefaultTargetPath } from '@/module/repository-templates/repository-identity';
import { REPOSITORY_TEMPLATE_REPO_LIMIT } from '@/module/repository-templates/types';
import type { TeamSummary } from '@/module/teams/types';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { useIsMobile } from './lib/useIsMobile';
import { teamApi } from './lib/teamApi';

const { Paragraph, Text, Title } = Typography;

function parseImportedRepos(value: string): RepositoryTemplateRepo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('JSON 格式错误，请检查语法');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('JSON 顶层必须是仓库数组');
  }
  if (parsed.length > REPOSITORY_TEMPLATE_REPO_LIMIT) {
    throw new Error(`一次最多导入 ${REPOSITORY_TEMPLATE_REPO_LIMIT} 个仓库`);
  }
  return parsed.map((item: unknown, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`第 ${index + 1} 项必须是对象`);
    }
    const repo = item as Record<string, unknown>;
    const fields = [
      ['git_url', 'git_url'],
      ['default_branch', 'default_branch'],
      ['path', 'path'],
    ] as const;
    for (const [field, label] of fields) {
      if (typeof repo[field] !== 'string' || !repo[field].trim()) {
        throw new Error(`第 ${index + 1} 项缺少有效的 ${label}`);
      }
    }
    return {
      gitUrl: (repo.git_url as string).trim(),
      branch: (repo.default_branch as string).trim(),
      targetPath: (repo.path as string).trim(),
    };
  });
}

export default function RepositoryTemplatesView() {
  useShellHeader({ title: '仓库模板', fullBleed: true }, []);
  const { selectedTeam } = useTeamSpace();
  if (!selectedTeam) return null;
  return <TeamRepositoryTemplates key={selectedTeam.id} team={selectedTeam} />;
}

function TeamRepositoryTemplates({ team }: { team: TeamSummary }) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const semantic = getSemantic(mode);
  const isMobile = useIsMobile();
  const teamId = team.id;
  const readOnly = team.my_role === 'observer';
  const [templates, setTemplates] = useState<RepositoryTemplate[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draftRepos, setDraftRepos] = useState<RepositoryTemplateRepo[]>([]);
  const [loading, setLoading] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importValue, setImportValue] = useState('');
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<RepositoryTemplate | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const mounted = useRef(false);
  const [form] = Form.useForm<RepositoryTemplateInput>();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void teamApi.listRepositoryTemplates(teamId)
      .then((templateRows) => {
        if (!active) return;
        setTemplates(templateRows);
        setSelectedId(templateRows[0]?.id ?? null);
      })
      .catch((error: unknown) => {
        if (active) message.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [message, teamId]);

  const selected = templates.find((template) => template.id === selectedId) ?? null;
  useEffect(() => setDraftRepos(selected?.repo_config ?? []), [selected]);

  const create = async () => {
    if (readOnly) return;
    let values: RepositoryTemplateInput;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    setCreating(true);
    try {
      const template = await teamApi.createRepositoryTemplate(teamId, values);
      setTemplates((current) => [template, ...current]);
      setSelectedId(template.id);
      setAddOpen(false);
      form.resetFields();
      message.success('仓库模板已创建');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCreating(false);
    }
  };

  const updateRepo = (
    index: number,
    field: 'gitUrl' | 'branch' | 'targetPath',
    value: string,
  ) => {
    setDraftRepos((current) =>
      current.map((repo, itemIndex) => itemIndex === index ? { ...repo, [field]: value } : repo),
    );
  };

  const updateGitUrl = (index: number, gitUrl: string) => {
    setDraftRepos((current) => current.map((repo, itemIndex) => {
      if (itemIndex !== index) return repo;
      const previousDefault = repositoryDefaultTargetPath(repo.gitUrl);
      const nextDefault = repositoryDefaultTargetPath(gitUrl);
      const shouldUseDefault = !repo.targetPath.trim() || repo.targetPath === previousDefault;
      return {
        ...repo,
        gitUrl,
        targetPath: shouldUseDefault && nextDefault ? nextDefault : repo.targetPath,
      };
    }));
  };

  const save = async () => {
    if (!selected || readOnly || saving || deleteTarget) return;
    setSaving(true);
    try {
      const template = await teamApi.updateRepositoryTemplateRepos(teamId, selected.id, { repos: draftRepos });
      setTemplates((current) => current.map((item) => item.id === template.id ? template : item));
      message.success('仓库模板已保存');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!deleteTarget || readOnly || deleting || saving || creating) return;
    const { id } = deleteTarget;
    setDeleting(true);
    setDeleteError(null);
    try {
      await teamApi.deleteRepositoryTemplate(teamId, id);
      if (!mounted.current) return;
      setTemplates((current) => current.filter((template) => template.id !== id));
      const nextId = isMobile ? null : templates.find((template) => template.id !== id)?.id ?? null;
      setSelectedId((current) => current === id ? nextId : current);
      setDeleteTarget(null);
      message.success('仓库模板已删除');
    } catch (error) {
      if (mounted.current) setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mounted.current) setDeleting(false);
    }
  };

  const importRepos = () => {
    try {
      const repos = parseImportedRepos(importValue);
      setDraftRepos(repos);
      setImportOpen(false);
      setImportValue('');
      message.success(`已导入 ${repos.length} 个仓库，请点击保存`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const exportRepos = async () => {
    const repos = draftRepos.map((repo) => ({
      git_url: repo.gitUrl,
      default_branch: repo.branch,
      path: repo.targetPath,
    }));
    try {
      await navigator.clipboard.writeText(JSON.stringify(repos, null, 2));
      message.success('JSON 配置已复制到剪贴板');
    } catch {
      message.error('复制失败，请检查浏览器剪贴板权限后重试');
    }
  };

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <aside
        style={{
          display: isMobile && selected ? 'none' : undefined,
          width: isMobile ? '100%' : 360,
          flex: isMobile ? '1 1 auto' : '0 0 360px',
          height: '100%',
          overflowY: 'auto',
          padding: space[3],
          background: isMobile ? undefined : semantic.bgSider,
          borderInlineEnd: isMobile ? undefined : `1px solid ${semantic.borderSecondary}`,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: space[2], marginBottom: space[3] }}>
          <div style={{ minWidth: 0 }}>
            <Text strong ellipsis style={{ display: 'block' }}>{team.name}</Text>
            <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
              {templates.length} 个仓库模板
            </Text>
          </div>
          {!readOnly ? (
            <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => setAddOpen(true)}>
              添加
            </Button>
          ) : null}
        </div>
        {loading ? <Skeleton active paragraph={{ rows: 5 }} /> : templates.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={<Text type="secondary">暂无仓库模板，点击右上角添加</Text>}
            style={{ paddingBlock: space[8] }}
          />
        ) : (
          <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>
            {templates.map((template) => {
              const active = template.id === selectedId;
              return (
                <div
                  key={template.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedId(template.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') setSelectedId(template.id);
                  }}
                  className="weacon-select-card"
                  data-active={active}
                  style={{ padding: space[3] }}
                >
                  <Space align="start" size={space[2]} style={{ width: '100%' }}>
                    <FileTextOutlined style={{ marginTop: 3, color: semantic.textTertiary }} />
                    <div style={{ minWidth: 0 }}>
                      <Text strong ellipsis style={{ display: 'block' }}>{template.name}</Text>
                      <Paragraph type="secondary" ellipsis={{ rows: 2 }} style={{ margin: `${space[1]}px 0 0` }}>
                        {template.description || '暂无描述'}
                      </Paragraph>
                    </div>
                  </Space>
                </div>
              );
            })}
          </Space>
        )}
      </aside>
      <main style={{ display: isMobile && !selected ? 'none' : 'block', flex: 1, minWidth: 0, overflowY: 'auto' }}>
        {selected ? (
          <div style={{ maxWidth: 960, margin: '0 auto', padding: space[6] }}>
            {isMobile ? <Button type="link" onClick={() => setSelectedId(null)}>返回模板列表</Button> : null}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: space[2] }}>
              <Title level={4} style={{ marginBottom: space[1], minWidth: 0, overflowWrap: 'anywhere' }}>{selected.name}</Title>
              {!readOnly ? (
                <Button
                  danger
                  icon={<DeleteOutlined aria-hidden />}
                  disabled={saving || creating || loading || deleting}
                  onClick={() => {
                    setDeleteError(null);
                    setDeleteTarget(selected);
                  }}
                >
                  删除模板
                </Button>
              ) : null}
            </div>
            <Paragraph type="secondary">{selected.description || '暂无描述'}</Paragraph>
            <div style={{ marginTop: space[6] }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: space[3] }}>
                <div>
                  <Text strong>Repo 模板</Text>
                  <Text type="secondary" style={{ display: 'block' }}>
                    创建关联任务时自动填充仓库、base 分支和 target path。
                  </Text>
                </div>
                {!readOnly ? (
                  <Button type="primary" icon={<SaveOutlined />} disabled={Boolean(deleteTarget)} loading={saving} onClick={() => void save()}>
                    保存
                  </Button>
                ) : null}
              </div>
              <Form layout="vertical">
                <Form.Item label="仓库配置">
                  <div style={{ width: '100%', overflowX: 'auto', paddingBottom: space[1] }}>
                    <Space
                      direction="vertical"
                      size={space[2]}
                      style={{ width: '100%', minWidth: 780 }}
                    >
                    {draftRepos.length ? (
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'minmax(300px, 2fr) minmax(110px, 0.6fr) minmax(260px, 1.5fr) 32px',
                          gap: space[2],
                        }}
                      >
                        <Text type="secondary">Git URL</Text>
                        <Text type="secondary">Base branch</Text>
                        <Text type="secondary">Target path</Text>
                        <span />
                      </div>
                    ) : null}
                    {draftRepos.map((repo, index) => (
                      <div
                        key={index}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'minmax(300px, 2fr) minmax(110px, 0.6fr) minmax(260px, 1.5fr) 32px',
                          gap: space[2],
                          alignItems: 'start',
                        }}
                      >
                        <Input
                          aria-label={`repo ${index + 1} git url`}
                          value={repo.gitUrl}
                          disabled={readOnly}
                          placeholder="git@github.com:team/repo.git"
                          onChange={(event) => updateGitUrl(index, event.target.value)}
                        />
                        <Input
                          aria-label={`repo ${index + 1} base branch`}
                          value={repo.branch}
                          disabled={readOnly}
                          placeholder="main"
                          onChange={(event) => updateRepo(index, 'branch', event.target.value)}
                        />
                        <Input
                          aria-label={`repo ${index + 1} target path`}
                          value={repo.targetPath}
                          disabled={readOnly}
                          placeholder="./repo"
                          onChange={(event) => updateRepo(index, 'targetPath', event.target.value)}
                        />
                        {!readOnly ? (
                          <Button
                            type="text"
                            danger
                            aria-label={`删除第 ${index + 1} 个仓库`}
                            icon={<DeleteOutlined />}
                            onClick={() => setDraftRepos((current) =>
                              current.filter((_, itemIndex) => itemIndex !== index))}
                          />
                        ) : null}
                      </div>
                    ))}
                    {!readOnly ? (
                      <Space>
                        <Button
                          type="dashed"
                          icon={<PlusOutlined />}
                          onClick={() => setDraftRepos((current) => [
                            ...current,
                            { gitUrl: '', branch: '', targetPath: '' },
                          ])}
                        >
                          添加 Repo
                        </Button>
                        <Button
                          icon={<CodeOutlined />}
                          onClick={() => setImportOpen(true)}
                        >
                          从 JSON 导入
                        </Button>
                        <Button
                          icon={<CopyOutlined />}
                          onClick={() => void exportRepos()}
                        >
                          导出 JSON
                        </Button>
                      </Space>
                    ) : null}
                    </Space>
                  </div>
                </Form.Item>
              </Form>
            </div>
          </div>
        ) : (
          <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Empty description={<Text type="secondary">选择一个仓库模板查看详情</Text>} />
          </div>
        )}
      </main>
      <Modal
        open={Boolean(deleteTarget) && !readOnly}
        title={`删除仓库模板「${deleteTarget?.name ?? ''}」？`}
        okText="删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        cancelButtonProps={{ disabled: deleting }}
        confirmLoading={deleting}
        closable={!deleting}
        mask={{ closable: !deleting }}
        keyboard={!deleting}
        onOk={() => void remove()}
        onCancel={() => { if (!deleting) setDeleteTarget(null); }}
      >
        <Paragraph>删除后无法恢复。</Paragraph>
        {deleteError ? <Alert type="error" showIcon title={deleteError} /> : null}
      </Modal>
      <Modal
        open={addOpen}
        title="创建仓库模板"
        okText="创建"
        cancelText="取消"
        confirmLoading={creating}
        onOk={() => void create()}
        onCancel={() => { setAddOpen(false); form.resetFields(); }}
        destroyOnClose
      >
        <Form form={form} layout="vertical" style={{ marginTop: space[3] }}>
          <Form.Item name="name" label="模板名称" rules={[{ required: true, message: '请输入模板名称' }]}>
            <Input placeholder="如：前端功能开发" />
          </Form.Item>
          <Form.Item name="description" label="描述（可选）">
            <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} placeholder="说明模板适用场景" />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        open={importOpen}
        title="从 JSON 导入 Repo"
        okText="导入"
        cancelText="取消"
        width={760}
        okButtonProps={{ disabled: !importValue.trim() }}
        onOk={importRepos}
        onCancel={() => {
          setImportOpen(false);
          setImportValue('');
        }}
        destroyOnClose
      >
        <Paragraph type="secondary" style={{ marginBottom: space[3] }}>
          输入仓库数组；git_url、default_branch、path 将分别导入为 Git URL、Base branch、Target path。导入会覆盖当前未保存的仓库配置。
        </Paragraph>
        <div
          style={{
            overflow: 'hidden',
            border: `1px solid ${semantic.borderSecondary}`,
            borderRadius: radius.sm,
          }}
        >
          <CodeMirror
            value={importValue}
            height="420px"
            theme={mode === 'dark' ? 'dark' : 'light'}
            placeholder={'[\n  {\n    "git_url": "git@github.com:team/repo.git",\n    "path": "repos/repo",\n    "default_branch": "master"\n  }\n]'}
            onChange={setImportValue}
            basicSetup={{ foldGutter: true, highlightActiveLine: true, lineNumbers: true }}
            style={{ fontSize: typography.fontSize.sm }}
          />
        </div>
      </Modal>
    </div>
  );
}
