'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { App, Button, Drawer, Empty, List, Skeleton, Space, Tabs, Typography } from 'antd';
import { CopyOutlined, SaveOutlined } from '@ant-design/icons';
import CodeMirror from '@uiw/react-codemirror';
import { withBase } from '../lib/basePath';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { CopyAiAgentConfigModal } from './CopyAiAgentConfigModal';

const { Text } = Typography;

export type ConfigurableAiAgentProvider = 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh';

interface ConfigFile {
  key: string;
  label: string;
  exists: boolean;
  secret?: boolean;
  content: string;
}

interface AgentConfigResult {
  files: ConfigFile[];
  plugins: string[];
  skills: string[];
}

interface AiAgentConfigDrawerProps {
  agentId: string;
  open: boolean;
  provider: ConfigurableAiAgentProvider | null;
  providerName: string;
  onClose: () => void;
}

export function AiAgentConfigDrawer({ agentId, open, provider, providerName, onClose }: AiAgentConfigDrawerProps) {
  const { message, modal } = App.useApp();
  const { mode } = useTheme();
  const semantic = getSemantic(mode);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [data, setData] = useState<AgentConfigResult | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [activeFile, setActiveFile] = useState('');
  const [copyOpen, setCopyOpen] = useState(false);

  const request = useCallback(async (provider: ConfigurableAiAgentProvider, init?: RequestInit) => {
    const query = init ? '' : `?provider=${encodeURIComponent(provider)}`;
    const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/aiagent-config${query}`), {
      ...init,
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
    const json = await response.json();
    if (!response.ok || !json?.ok) throw new Error(json?.error || 'Agent 配置请求失败');
    return json.result as AgentConfigResult;
  }, [agentId]);

  useEffect(() => {
    if (!open || !provider) return;
    let cancelled = false;
    setLoading(true);
    setData(null);
    void request(provider)
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setDrafts(Object.fromEntries(result.files.map((file) => [file.key, file.content])));
        setActiveFile(result.files[0]?.key ?? '');
      })
      .catch((error) => { if (!cancelled) message.error(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [message, open, provider, request]);

  const currentFile = data?.files.find((file) => file.key === activeFile);
  const dirty = currentFile ? drafts[currentFile.key] !== currentFile.content : false;
  const hasUnsavedChanges = data?.files.some((file) => drafts[file.key] !== file.content) ?? false;

  const requestClose = useCallback(() => {
    if (!hasUnsavedChanges) {
      onClose();
      return;
    }
    modal.confirm({
      title: '放弃未保存的修改？',
      content: '配置文件中的修改尚未保存，关闭后将无法恢复。',
      okText: '放弃修改',
      cancelText: '继续编辑',
      okButtonProps: { danger: true },
      onOk: onClose,
    });
  }, [hasUnsavedChanges, modal, onClose]);

  const save = useCallback(async () => {
    if (!provider || !currentFile) return;
    setSaving(true);
    try {
      await request(provider, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, key: currentFile.key, content: drafts[currentFile.key] ?? '' }),
      });
      if (currentFile.secret) {
        const refreshed = await request(provider) as AgentConfigResult;
        setData(refreshed);
        setDrafts(current => ({ ...current, [currentFile.key]: refreshed.files.find(file => file.key === currentFile.key)?.content ?? '' }));
        message.success('凭据已保存');
        return;
      }
      setData((current) => current ? {
        ...current,
        files: current.files.map((file) => file.key === currentFile.key
          ? { ...file, exists: true, content: drafts[currentFile.key] ?? '' }
          : file),
      } : current);
      message.success(`${currentFile.label} 已保存`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [currentFile, drafts, message, provider, request]);

  const collection = useCallback((items: string[], emptyText: string) => items.length > 0 ? (
    <List size="small" bordered dataSource={items} renderItem={(item) => <List.Item><Text code>{item}</Text></List.Item>} />
  ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyText} />, []);

  const tabItems = useMemo(() => [{
    key: 'config',
    label: '配置文件',
    children: data?.files.length ? (
      <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
        {data.files.length > 1 ? <Tabs size="small" activeKey={activeFile} onChange={setActiveFile} items={data.files.map((file) => ({ key: file.key, label: file.label }))} /> : null}
        {currentFile ? (
          <>
            <Space style={{ width: '100%', justifyContent: 'space-between' }}>
              <Text code>{currentFile.label}</Text>
              <Space>
                <Button icon={<CopyOutlined />} onClick={() => setCopyOpen(true)}>复制到其他 DevBox</Button>
                <Button type="primary" icon={<SaveOutlined />} loading={saving} disabled={!dirty} onClick={() => void save()}>保存</Button>
              </Space>
            </Space>
            <div style={{ border: `1px solid ${semantic.borderSecondary}`, borderRadius: radius.sm, overflow: 'hidden' }}>
              <CodeMirror
                value={drafts[currentFile.key] ?? ''}
                height="calc(100vh - 245px)"
                minHeight="360px"
                theme={mode === 'dark' ? 'dark' : 'light'}
                onChange={(content) => setDrafts((current) => ({ ...current, [currentFile.key]: content }))}
                basicSetup={{ foldGutter: true, highlightActiveLine: true, lineNumbers: true }}
                style={{ fontSize: typography.fontSize.sm }}
              />
            </div>
          </>
        ) : null}
      </Space>
    ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前 Agent 暂无可编辑配置文件" />,
  }, {
    key: 'plugins', label: 'Plugins', children: collection(data?.plugins ?? [], '未发现 user 级 Plugin'),
  }, {
    key: 'skills', label: 'Skills', children: collection(data?.skills ?? [], '未发现 user 级 Skill'),
  }], [activeFile, collection, currentFile, data, dirty, drafts, mode, save, saving, semantic.borderSecondary]);

  return (
    <Drawer title={`${providerName} 配置`} open={open} onClose={requestClose} width={1200} destroyOnClose>
      {loading ? <Skeleton active /> : <Tabs defaultActiveKey="config" items={tabItems} />}
      {provider && currentFile ? (
        <CopyAiAgentConfigModal
          open={copyOpen}
          sourceAgentId={agentId}
          provider={provider}
          fileKey={currentFile.key}
          fileLabel={currentFile.label}
          sourceContent={drafts[currentFile.key] ?? ''}
          onClose={() => setCopyOpen(false)}
        />
      ) : null}
    </Drawer>
  );
}
