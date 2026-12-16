'use client';

import { CopyOutlined } from '@ant-design/icons';
import { App, Button, Flex, Modal, Typography } from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { withBase } from '../lib/basePath';
import { ShellTerminal } from './TaskShell';

const { Paragraph, Text } = Typography;

type AiAgentProvider = 'claude-code' | 'codex' | 'traex' | 'pi' | 'dsh';

interface AiAgentInstallModalProps {
  agentId: string;
  open: boolean;
  provider: AiAgentProvider | null;
  providerName: string;
  onClose: () => void;
  onInstalled: () => void;
}

export function AiAgentInstallModal({ agentId, open, provider, providerName, onClose, onInstalled }: AiAgentInstallModalProps) {
  const { message } = App.useApp();
  const [closing, setClosing] = useState(false);
  const command = provider === 'traex' ? 'traex --version' : provider
    ? `weacon-cli setup --coding-agent ${provider}`
    : '';
  const requestUrl = withBase(`/api/agents/${encodeURIComponent(agentId)}/terminal`);
  const requestBody = useMemo(() => ({ provider }), [provider]);

  const terminate = useCallback(async () => {
    if (!provider) return;
    const response = await fetch(requestUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, operation: 'terminate' }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
    if (!response.ok || !result.ok) throw new Error(result.error || '临时 Shell 关闭失败');
  }, [provider, requestUrl]);

  const close = useCallback(async (refresh: boolean) => {
    if (closing) return;
    setClosing(true);
    try {
      await terminate();
    } catch (error) {
      void message.warning(error instanceof Error ? error.message : String(error));
    } finally {
      if (refresh) onInstalled();
      onClose();
      setClosing(false);
    }
  }, [closing, message, onClose, onInstalled, terminate]);

  const copyCommand = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(command);
      void message.success('命令已复制');
    } catch {
      void message.error('复制失败，请手动复制命令');
    }
  }, [command, message]);

  useEffect(() => {
    if (!open || !provider) return;
    const cleanup = () => {
      const body = new Blob([JSON.stringify({ provider, operation: 'terminate' })], { type: 'application/json' });
      navigator.sendBeacon(requestUrl, body);
    };
    window.addEventListener('pagehide', cleanup);
    return () => window.removeEventListener('pagehide', cleanup);
  }, [open, provider, requestUrl]);

  return (
    <Modal
      title={`安装 ${providerName}`}
      open={open && provider !== null}
      width={920}
      onCancel={() => void close(false)}
      closable={!closing}
      maskClosable={!closing}
      destroyOnHidden
      footer={[
        <Button key="close" disabled={closing} onClick={() => void close(false)}>关闭</Button>,
        <Button key="done" type="primary" loading={closing} onClick={() => void close(true)}>已完成安装</Button>,
      ]}
    >
      <Flex vertical gap={12}>
        <Text>{provider === 'traex' ? '请按 TraeX 的安装说明配置后，检查命令是否可用。' : '请在下方临时终端中执行安装命令。'}</Text>
        <Flex gap={8} align="flex-start">
          <Paragraph code copyable={{ text: command }} style={{ flex: 1, margin: 0, overflowWrap: 'anywhere' }}>
            {command}
          </Paragraph>
          <Button icon={<CopyOutlined />} onClick={() => void copyCommand()}>
            复制
          </Button>
        </Flex>
        <div style={{ height: 430, minHeight: 0, overflow: 'hidden', borderRadius: 'var(--bx-radius-md)' }}>
          {provider ? (
            <ShellTerminal
              taskId={`devbox-setup-${provider}`}
              shellId="default"
              active={open}
              requestUrl={requestUrl}
              requestBody={requestBody}
              onTerminate={terminate}
            />
          ) : null}
        </div>
      </Flex>
    </Modal>
  );
}
