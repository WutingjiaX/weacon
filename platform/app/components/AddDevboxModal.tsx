'use client';

import { Button, Modal, Segmented } from 'antd';
import { useIsMobile } from '../lib/useIsMobile';
import type { ConnectionType } from '../lib/devboxBinding';
import { LocalMachineInstructions } from './LocalMachineInstructions';
import { space } from '@/theme/tokens';


interface AddDevboxModalProps {
  open: boolean;
  commands: string[];
  refreshing: boolean;
  refreshSecondsLeft: number;
  onClose: () => void;
  onRefresh: () => void;
  connectionType: ConnectionType;
  onConnectionTypeChange: (connectionType: ConnectionType) => void;
}

function formatCountdown(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function AddDevboxModal({
  open,
  commands,
  refreshing,
  refreshSecondsLeft,
  onClose,
  onRefresh,
  connectionType,
  onConnectionTypeChange,
}: AddDevboxModalProps) {
  const isMobile = useIsMobile();
  return (
    <Modal
      open={open}
      title="新增机器"
      width={isMobile ? 'calc(100vw - 16px)' : 660}
      style={isMobile ? { top: 8, maxWidth: 'calc(100vw - 16px)' } : undefined}
      styles={isMobile ? { body: { maxHeight: 'calc(100dvh - 132px)', overflowY: 'auto' } } : undefined}
      onCancel={onClose}
      footer={<Button onClick={onClose}>关闭</Button>}
      destroyOnClose
    >
      <Segmented
        block
        disabled={refreshing}
        value={connectionType}
        options={[
          { label: '出站开发机', value: 'ws' },
          { label: '本地设备', value: 'local' },
          { label: '内网直连', value: 'devbox' },
        ]}
        onChange={(value) => onConnectionTypeChange(value as ConnectionType)}
        style={{ marginBottom: space[4] }}
      />
      {commands.length === 3 && (
        <LocalMachineInstructions
          connectionType={connectionType}
          commands={commands}
          refreshing={refreshing}
          countdown={formatCountdown(refreshSecondsLeft)}
          onRefresh={onRefresh}
        />
      )}
    </Modal>
  );
}
