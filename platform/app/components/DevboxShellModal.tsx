'use client';

import { Button, Modal } from 'antd';
import { useCallback, useMemo } from 'react';
import { withBase } from '../lib/basePath';
import { ShellTerminal } from './TaskShell';

interface DevboxShellModalProps {
  agentId: string;
  devboxName: string;
  open: boolean;
  onClose: () => void;
}

export function DevboxShellModal({ agentId, devboxName, open, onClose }: DevboxShellModalProps) {
  const requestUrl = withBase(`/api/agents/${encodeURIComponent(agentId)}/terminal`);
  const requestBody = useMemo(() => ({ purpose: 'shell' }), []);

  const terminate = useCallback(async () => {
    const response = await fetch(requestUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...requestBody, operation: 'terminate' }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
    if (!response.ok || !result.ok) throw new Error(result.error || 'DevBox Shell 关闭失败');
  }, [requestBody, requestUrl]);

  return (
    <Modal
      title={`${devboxName} Shell`}
      open={open}
      width={960}
      onCancel={onClose}
      destroyOnHidden
      footer={<Button onClick={onClose}>关闭</Button>}
    >
      <div style={{ height: 'min(620px, calc(100vh - 220px))', minHeight: 360, overflow: 'hidden', borderRadius: 'var(--bx-radius-md)' }}>
        <ShellTerminal
          taskId="devbox-shell"
          shellId="default"
          active={open}
          pauseWhenIdle
          requestUrl={requestUrl}
          requestBody={requestBody}
          scopeLabel="DevBox"
          onTerminate={terminate}
        />
      </div>
    </Modal>
  );
}
