'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { App, Checkbox, Empty, Modal, Skeleton, Space, Tag, Typography } from 'antd';
import { MergeView } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { withBase } from '../lib/basePath';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import type { ConfigurableAiAgentProvider } from './AiAgentConfigDrawer';

const { Text } = Typography;

interface Agent {
  agent_id: string;
  hostname: string | null;
  name: string | null;
  status: string;
  device_type?: 'devbox' | 'local';
}

interface TargetState {
  loading: boolean;
  content?: string;
  error?: string;
}

interface Props {
  open: boolean;
  sourceAgentId: string;
  provider: ConfigurableAiAgentProvider;
  fileKey: string;
  fileLabel: string;
  sourceContent: string;
  onClose: () => void;
}

function agentName(agent: Agent) {
  return agent.name ?? agent.hostname ?? agent.agent_id.slice(0, 8);
}

function ConfigMergeView({ target, source, dark }: { target: string; source: string; dark: boolean }) {
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!root.current) return;
    const readOnly = [basicSetup, EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.theme({
      '&': {
        fontSize: `${typography.fontSize.sm}px`,
        color: 'var(--ant-color-text)',
        backgroundColor: 'var(--ant-color-bg-container)',
      },
      '.cm-gutters': {
        color: 'var(--ant-color-text-secondary)',
        backgroundColor: 'var(--ant-color-bg-layout)',
        borderColor: 'var(--ant-color-border-secondary)',
      },
    }, { dark })];
    const view = new MergeView({
      parent: root.current,
      a: { doc: target, extensions: readOnly },
      b: { doc: source, extensions: readOnly },
      highlightChanges: true,
      gutter: true,
      collapseUnchanged: { margin: 3, minSize: 8 },
    });
    view.dom.style.height = '300px';
    view.dom.style.overflow = 'auto';
    return () => view.destroy();
  }, [dark, source, target]);

  return <div ref={root} style={{ border: '1px solid var(--ant-color-border-secondary)', borderRadius: radius.sm, overflow: 'hidden' }} />;
}

export function CopyAiAgentConfigModal({
  open,
  sourceAgentId,
  provider,
  fileKey,
  fileLabel,
  sourceContent,
  onClose,
}: Props) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const semantic = getSemantic(mode);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [targets, setTargets] = useState<Record<string, TargetState>>({});
  const [loading, setLoading] = useState(false);
  const [copying, setCopying] = useState(false);
  const requestGeneration = useRef(0);

  const fetchConfig = useCallback(async (agentId: string) => {
    const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/aiagent-config?provider=${encodeURIComponent(provider)}`), {
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
    const json = await response.json();
    if (!response.ok || !json?.ok) throw new Error(json?.error || '读取配置失败');
    const file = (json.result?.files as Array<{ key: string; content: string }> | undefined)?.find((item) => item.key === fileKey);
    if (!file) throw new Error(`目标不支持 ${fileLabel}`);
    return file.content;
  }, [fileKey, fileLabel, provider]);

  useEffect(() => {
    if (!open) return;
    const generation = ++requestGeneration.current;
    const controller = new AbortController();
    setLoading(true);
    setAgents([]);
    setSelected([]);
    setTargets({});
    void fetch(withBase('/api/agents'), { cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]) })
      .then(async (response) => {
        const json = await response.json();
        if (!response.ok || !json?.ok) throw new Error(json?.error || '获取 DevBox 列表失败');
        if (generation !== requestGeneration.current) return;
        setAgents((json.agents as Agent[]).filter((agent) => agent.agent_id !== sourceAgentId && agent.device_type !== 'local'));
      })
      .catch((error) => {
        if (generation === requestGeneration.current && !controller.signal.aborted) {
          message.error(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        if (generation === requestGeneration.current) setLoading(false);
      });
    return () => {
      controller.abort();
      if (generation === requestGeneration.current) requestGeneration.current += 1;
    };
  }, [fileKey, message, open, provider, sourceAgentId]);

  const toggle = useCallback((agentId: string, checked: boolean) => {
    setSelected((current) => checked ? [...current, agentId] : current.filter((id) => id !== agentId));
    if (!checked || targets[agentId]?.loading || targets[agentId]?.content !== undefined) return;
    const generation = requestGeneration.current;
    setTargets((current) => ({ ...current, [agentId]: { loading: true } }));
    void fetchConfig(agentId)
      .then((content) => {
        if (generation === requestGeneration.current) {
          setTargets((current) => ({ ...current, [agentId]: { loading: false, content } }));
        }
      })
      .catch((error) => {
        if (generation === requestGeneration.current) {
          setTargets((current) => ({
            ...current,
            [agentId]: { loading: false, error: error instanceof Error ? error.message : String(error) },
          }));
        }
      });
  }, [fetchConfig, targets]);

  const copy = useCallback(async () => {
    setCopying(true);
    const results = await Promise.allSettled(selected.map(async (agentId) => {
      const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/aiagent-config`), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, key: fileKey, content: sourceContent }),
        signal: AbortSignal.timeout(8_000),
      });
      const json = await response.json();
      if (!response.ok || !json?.ok) throw new Error(json?.error || '覆盖失败');
    }));
    const failures = results.flatMap((result, index) => {
      if (result.status !== 'rejected') return [];
      const agent = agents.find((item) => item.agent_id === selected[index]);
      return [agent ? agentName(agent) : selected[index]];
    });
    setCopying(false);
    if (failures.length > 0) {
      message.error(`以下 DevBox 覆盖失败：${failures.join('、')}`);
      return;
    }
    message.success(`已将 ${fileLabel} 复制到 ${selected.length} 个 DevBox`);
    onClose();
  }, [agents, fileKey, fileLabel, message, onClose, provider, selected, sourceContent]);

  return (
    <Modal
      title={`复制 ${fileLabel} 到其他 DevBox`}
      open={open}
      width={1100}
      okText="确认覆盖"
      cancelText="取消"
      okButtonProps={{ disabled: selected.length === 0 || selected.some((id) => targets[id]?.loading || targets[id]?.error !== undefined) }}
      confirmLoading={copying}
      onOk={() => void copy()}
      onCancel={onClose}
      destroyOnClose
    >
      <Text type="secondary">选择目标后可对比目标配置（左）与当前配置（右）。确认后将直接覆盖目标配置。</Text>
      <div style={{ marginTop: space[3], maxHeight: '65vh', overflowY: 'auto' }}>
        {loading ? <Skeleton active /> : agents.length === 0 ? <Empty description="暂无其他 DevBox" /> : (
          <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>
            {agents.map((agent) => {
              const checked = selected.includes(agent.agent_id);
              const target = targets[agent.agent_id];
              return (
                <div key={agent.agent_id} style={{ border: `1px solid ${semantic.borderSecondary}`, borderRadius: radius.md, padding: space[3] }}>
                  <Checkbox checked={checked} onChange={(event) => toggle(agent.agent_id, event.target.checked)}>
                    <Text strong>{agentName(agent)}</Text>
                    <Tag color={agent.status === 'online' ? 'success' : 'default'} style={{ marginInlineStart: space[2] }}>{agent.status}</Tag>
                  </Checkbox>
                  {checked ? (
                    <div style={{ marginTop: space[3] }}>
                      {target?.loading ? <Skeleton active paragraph={{ rows: 4 }} /> : target?.error ? <Text type="danger">{target.error}</Text> : (
                        <ConfigMergeView target={target?.content ?? ''} source={sourceContent} dark={mode === 'dark'} />
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </Space>
        )}
      </div>
    </Modal>
  );
}
