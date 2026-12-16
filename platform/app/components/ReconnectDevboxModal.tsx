'use client';

import type { ConnectionType } from '../lib/devboxBinding';
import { LocalMachineInstructions } from './LocalMachineInstructions';
import { Button, Modal, Typography } from 'antd';
import { useIsMobile } from '../lib/useIsMobile';

const { Paragraph } = Typography;

interface ReconnectDevboxModalProps {
  open: boolean;
  commands: string[];
  refreshing: boolean;
  refreshSecondsLeft: number;
  connectionType: ConnectionType;
  onClose: () => void;
  onRefresh: () => void;
}

function formatCountdown(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function ReconnectDevboxModal({
  open,
  commands,
  refreshing,
  refreshSecondsLeft,
  connectionType,
  onClose,
  onRefresh,
}: ReconnectDevboxModalProps) {
  const isMobile = useIsMobile();

  return (
    <Modal
      open={open}
      title={connectionType === 'local' ? '重新连接本地机器' : '重新连接 DevBox'}
      width={isMobile ? 'calc(100vw - 16px)' : undefined}
      style={isMobile ? { top: 8, maxWidth: 'calc(100vw - 16px)' } : undefined}
      styles={isMobile ? { body: { maxHeight: 'calc(100dvh - 132px)', overflowY: 'auto' } } : undefined}
      onCancel={onClose}
      footer={<Button onClick={onClose}>关闭</Button>}
      destroyOnClose
    >
      <Paragraph>先在 Weacon 仓库中停止现有进程。</Paragraph>
      <Paragraph code copyable>pnpm run cli stop</Paragraph>
      <LocalMachineInstructions
        connectionType={connectionType}
        commands={commands}
        refreshing={refreshing}
        countdown={formatCountdown(refreshSecondsLeft)}
        onRefresh={onRefresh}
      />
    </Modal>
  );
}
