'use client';

import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { useEffect, useState } from 'react';
import { App, Button, Checkbox, Empty, Form, Input, List, Modal, Segmented, Select, Tag, Typography } from 'antd';
import type { FormInstance } from 'antd';
import type { RepositoryTemplate } from '@/module/repository-templates';
import { space } from '@/theme/tokens';
import { withBase } from '../lib/basePath';

const { Text, Paragraph } = Typography;

const GIT_URL_PATTERN = /^(?:git@[^:\s]+:[^\s]+|https?:\/\/[^\s]+)$/;

export function repoNameFromGitUrl(url: string): string {
  return url.replace(/\/+$/, '').split(/[/:]/).pop()?.replace(/\.git$/i, '') ?? '';
}

export interface AddRepoForm {
  cloneRows?: Array<{ url?: string; name?: string }>;
  repositoryTemplateId?: number;
  path?: string;
  name?: string;
  directoryPath?: string;
  directoryRepositories?: string[];
}

export type AddRepoMode = 'clone' | 'link' | 'directory';

interface DiscoveredRepository {
  name: string;
  path: string;
  remoteUrl: string | null;
  defaultBranch: string | null;
  available: boolean;
  unavailableReason?: string;
}

interface AddRepoModalProps {
  open: boolean;
  mobile: boolean;
  adding: boolean;
  agentId: string;
  devboxName: string;
  form: FormInstance<AddRepoForm>;
  repositoryTemplates: RepositoryTemplate[];
  loadingRepositoryTemplates: boolean;
  mode: AddRepoMode;
  onModeChange: (mode: AddRepoMode) => void;
  onSubmit: () => void;
  onClose: () => void;
}

export function AddRepoModal({
  open,
  mobile,
  adding,
  agentId,
  devboxName,
  form,
  repositoryTemplates,
  loadingRepositoryTemplates,
  mode,
  onModeChange,
  onSubmit,
  onClose,
}: AddRepoModalProps) {
  const { message } = App.useApp();
  const [scanning, setScanning] = useState(false);
  const [repositories, setRepositories] = useState<DiscoveredRepository[]>([]);

  useEffect(() => {
    if (!open || mode !== 'directory') setRepositories([]);
  }, [mode, open]);

  const scanDirectory = async () => {
    try {
      await form.validateFields(['directoryPath']);
    } catch {
      return;
    }
    const directoryPath = form.getFieldValue('directoryPath')?.trim();
    setScanning(true);
    try {
      const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'repo-scan', payload: { path: directoryPath } }),
      });
      const json = await response.json();
      const body = json.body ?? json;
      if (!response.ok || !body?.ok) throw new Error(body?.error || '目录检测失败');
      const next = Array.isArray(body.result?.repositories)
        ? body.result.repositories as DiscoveredRepository[]
        : [];
      setRepositories(next);
      form.setFieldValue('directoryRepositories', next.filter((repository) => repository.available).map((repository) => repository.path));
      if (next.length === 0) message.info('该目录的直接子目录中没有 Git 仓库');
    } catch (error) {
      setRepositories([]);
      form.setFieldValue('directoryRepositories', []);
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setScanning(false);
    }
  };

  const applyRepositoryTemplate = (templateId?: number) => {
    if (templateId === undefined) return;
    const template = repositoryTemplates.find((item) => item.id === templateId);
    if (!template) return;
    form.setFieldValue('cloneRows', template.repo_config.length > 0
      ? template.repo_config.map((repo) => ({
          url: repo.gitUrl,
          name: repoNameFromGitUrl(repo.gitUrl),
        }))
      : [{}]);
  };

  return (
    <Modal
      open={open}
      title="Add repo"
      width={mobile ? 'calc(100vw - 16px)' : 760}
      style={mobile ? { top: 8, maxWidth: 'calc(100vw - 16px)' } : undefined}
      styles={mobile ? { body: { maxHeight: 'calc(100dvh - 150px)', overflowY: 'auto' } } : undefined}
      okText={mode === 'clone' ? '确认 clone' : mode === 'directory' ? '一键关联' : '确认关联'}
      confirmLoading={adding}
      onOk={onSubmit}
      onCancel={onClose}
      destroyOnClose
    >
      <Segmented<AddRepoMode>
        block
        value={mode}
        options={[
          { label: 'Clone 新仓库', value: 'clone' },
          { label: '关联已有仓库', value: 'link' },
          { label: '从目录导入', value: 'directory' },
        ]}
        onChange={onModeChange}
        style={{ marginTop: space[2], marginBottom: space[3] }}
      />
      {mode === 'clone' ? (
        <Paragraph type="secondary">
          clone 到 <Text code>{devboxName}</Text> 的 <Text code>~/.weacon/repos</Text> 下。
        </Paragraph>
      ) : mode === 'link' ? (
        <Paragraph type="secondary">
          关联 <Text code>{devboxName}</Text> 上已有的 Git 仓库。解除关联时不会删除原目录。
        </Paragraph>
      ) : (
        <Paragraph type="secondary">
          检测 <Text code>{devboxName}</Text> 指定目录下的直接子目录，并批量关联其中的 Git 仓库。
        </Paragraph>
      )}
      <Form form={form} layout="vertical" requiredMark="optional">
        {mode === 'clone' ? (
          <>
            <Form.Item name="repositoryTemplateId" label="仓库模板（可选）">
              <Select
                allowClear
                loading={loadingRepositoryTemplates}
                placeholder="选择后自动填入仓库列表"
                options={repositoryTemplates.map((template) => ({
                  value: template.id,
                  label: template.name,
                }))}
                onChange={applyRepositoryTemplate}
              />
            </Form.Item>
            <Form.List name="cloneRows" initialValue={[{}]}>
              {(fields, { add, remove }) => (
                <>
                  {fields.map((field) => (
                    <div
                      key={field.key}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) 32px',
                        alignItems: 'start',
                        gap: space[2],
                      }}
                    >
                      <Form.Item
                        {...field}
                        name={[field.name, 'url']}
                        label={field.name === 0 ? 'Git URL' : undefined}
                        rules={[
                          { required: true, message: '请输入 Git URL' },
                          { pattern: GIT_URL_PATTERN, message: '请输入合法的 Git URL' },
                        ]}
                        style={{ flex: 2, marginBottom: space[2] }}
                      >
                        <Input placeholder="git@github.com:example-org/sample-repo.git" />
                      </Form.Item>
                      <Form.Item
                        {...field}
                        name={[field.name, 'name']}
                        label={field.name === 0 ? 'Repo name（可选）' : undefined}
                        tooltip={field.name === 0 ? '不填则从 Git URL 推导' : undefined}
                        style={{ flex: 1, marginBottom: space[2] }}
                      >
                        <Input placeholder="默认从 Git URL 推导" />
                      </Form.Item>
                      <Button
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        aria-label="删除这一行"
                        disabled={fields.length === 1}
                        style={{ marginTop: field.name === 0 ? 30 : 0 }}
                        onClick={() => remove(field.name)}
                      />
                    </div>
                  ))}
                  <Button block type="dashed" icon={<PlusOutlined />} onClick={() => add()}>
                    添加一行
                  </Button>
                </>
              )}
            </Form.List>
          </>
        ) : mode === 'link' ? (
          <>
            <Form.Item
              name="path"
              label="DevBox 上的仓库绝对路径"
              rules={[
                { required: true, message: '请输入仓库绝对路径' },
                { pattern: /^\//, message: '请输入绝对路径，如 /home/dev/projects/sample-app' },
              ]}
            >
              <Input placeholder="/home/dev/projects/sample-app" />
            </Form.Item>
            <Form.Item name="name" label="Repo name（可选）" tooltip="不填则使用目录名">
              <Input placeholder="默认取目录名" />
            </Form.Item>
          </>
        ) : (
          <>
            <Form.Item
              name="directoryPath"
              label="DevBox 上的目录"
              rules={[
                { required: true, message: '请输入要检测的目录' },
                { pattern: /^(?:\/|~(?:\/|$))/, message: '请输入绝对路径或 ~/ 开头的路径' },
              ]}
            >
              <Input.Search
                placeholder="~/repos"
                enterButton="检测 Git 仓库"
                loading={scanning}
                onChange={() => {
                  setRepositories([]);
                  form.setFieldValue('directoryRepositories', []);
                }}
                onSearch={() => void scanDirectory()}
              />
            </Form.Item>
            {repositories.length > 0 ? (
              <Form.Item
                name="directoryRepositories"
                label={`检测到 ${repositories.length} 个 Git 仓库`}
                rules={[{ required: true, type: 'array', min: 1, message: '请至少选择一个可关联的仓库' }]}
              >
                <Checkbox.Group style={{ width: '100%' }}>
                  <List
                    size="small"
                    bordered
                    dataSource={repositories}
                    renderItem={(repository) => (
                      <List.Item>
                        <Checkbox value={repository.path} disabled={!repository.available} style={{ width: '100%' }}>
                          <span style={{ display: 'flex', flexWrap: 'wrap', gap: space[1], alignItems: 'center' }}>
                            <Text strong>{repository.name}</Text>
                            {repository.defaultBranch ? <Tag>{repository.defaultBranch}</Tag> : null}
                            {!repository.available ? <Tag color="default">{repository.unavailableReason}</Tag> : null}
                            <Text type="secondary" style={{ width: '100%' }}>{repository.path}</Text>
                          </span>
                        </Checkbox>
                      </List.Item>
                    )}
                  />
                </Checkbox.Group>
              </Form.Item>
            ) : scanning ? null : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="输入目录后检测 Git 仓库" />
            )}
          </>
        )}
      </Form>
    </Modal>
  );
}
