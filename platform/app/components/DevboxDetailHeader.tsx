'use client';

import { Button, Input, Space, Tooltip, Typography } from 'antd';
import { CodeOutlined, DeleteOutlined, EditOutlined, ReloadOutlined, StarFilled, StarOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import { BusinessTag } from './BusinessTag';

const { Text } = Typography;

interface DevboxDetailHeaderProps {
  mobile: boolean;
  devboxPickerAction?: React.ReactNode;
  title: string;
  ip: string;
  port: number;
  status: string;
  version: string | null;
  editingName: boolean;
  nameDraft: string;
  savingName: boolean;
  cloneRunning: boolean;
  reconnectVisible: boolean;
  pinging?: boolean;
  updating?: boolean;
  restarting?: boolean;
  restartPending?: boolean;
  deleting?: boolean;
  isDefault: boolean;
  savingDefault: boolean;
  manageable: boolean;
  onStartEditing: () => void;
  onNameDraftChange: (name: string) => void;
  onSaveName: () => void;
  onReconnect: () => void;
  onPing: () => void;
  onUpdate: () => void;
  onRestart: () => void;
  onShell: () => void;
  onDelete: () => void;
  onToggleDefault: () => void;
}

export function DevboxDetailHeader({
  mobile,
  devboxPickerAction,
  title,
  ip,
  port,
  status,
  version,
  editingName,
  nameDraft,
  savingName,
  cloneRunning,
  reconnectVisible,
  pinging,
  updating,
  restarting,
  restartPending,
  deleting,
  isDefault,
  savingDefault,
  manageable,
  onStartEditing,
  onNameDraftChange,
  onSaveName,
  onReconnect,
  onPing,
  onUpdate,
  onRestart,
  onShell,
  onDelete,
  onToggleDefault,
}: DevboxDetailHeaderProps) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const restartDisabled = status !== 'online' || cloneRunning || updating || deleting || restartPending;
  const normalizedStatus = status.toLowerCase();
  const statusColor = normalizedStatus === 'online' ? s.colorSuccess : normalizedStatus === 'offline' ? s.textDisabled : s.colorWarningFill;
  const statusLabel = normalizedStatus === 'online' ? '在线' : normalizedStatus === 'offline' ? '离线' : status;
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: mobile ? 'column' : 'row',
        justifyContent: 'space-between',
        alignItems: mobile ? 'stretch' : 'center',
        gap: space[3],
        minWidth: 0,
        paddingBottom: space[4],
        borderBottom: `1px solid ${s.borderSecondary}`,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: space[1], minWidth: 0 }}>
        <Space size={space[1]} align="center" style={{ minWidth: 0 }}>
          {devboxPickerAction}
          {editingName ? (
            <Input
              autoFocus
              value={nameDraft}
              maxLength={255}
              disabled={savingName}
              aria-label="DevBox 名称"
              onChange={(event) => onNameDraftChange(event.target.value)}
              onBlur={onSaveName}
              onPressEnter={(event) => event.currentTarget.blur()}
              style={{
                width: mobile ? 'min(220px, calc(100vw - 112px))' : 240,
                fontSize: typography.fontSize.lg,
                fontWeight: 600,
              }}
            />
          ) : (
            <Typography.Title
              level={2}
              ellipsis
              style={{
                margin: 0,
                maxWidth: mobile ? 'calc(100vw - 132px)' : 420,
                fontSize: typography.fontSize.xl,
                fontWeight: typography.fontWeight.semibold,
                letterSpacing: '-0.015em',
              }}
            >
              {title}
            </Typography.Title>
          )}
          {manageable ? (
            <Tooltip title="编辑名称">
              <Button type="text" size="small" icon={<EditOutlined />} aria-label="编辑 DevBox 名称" onClick={onStartEditing} />
            </Tooltip>
          ) : null}
          {manageable ? (
            <Tooltip title={isDefault ? '默认开发机 · 点击取消默认' : '设为默认开发机'}>
              <Button
                type="text"
                size="small"
                aria-pressed={isDefault}
                aria-label={isDefault ? '取消默认' : '设为默认'}
                icon={isDefault ? <StarFilled style={{ color: s.colorPrimary }} /> : <StarOutlined />}
                loading={savingDefault}
                onClick={onToggleDefault}
              />
            </Tooltip>
          ) : null}
        </Space>
        <Space size={space[2]} align="center" wrap split={<span aria-hidden style={{ color: s.textDisabled }}>·</span>} style={{ fontSize: typography.fontSize.sm }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: space[1] + 2, color: s.textSecondary }}>
            <span className="weacon-status-dot" aria-hidden data-pulse={normalizedStatus === 'online' || undefined} style={{ color: statusColor }} />
            {statusLabel}
          </span>
          <Text type="secondary" copyable={{ text: `${ip}:${port}`, tooltips: ['复制地址', '已复制'] }} style={{ fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.sm }}>
            {ip}:{port}
          </Text>
          {version && (
            <Text type="secondary" className="weacon-tabular" style={{ fontSize: typography.fontSize.sm }}>
              v{version}
            </Text>
          )}
          {isDefault ? <BusinessTag type="neutral" compact bordered={false}>默认</BusinessTag> : null}
        </Space>
      </div>
      <Space size={space[2]} wrap style={{ justifyContent: mobile ? 'flex-end' : undefined }}>
        {manageable && reconnectVisible && (
          <Button size="small" danger onClick={onReconnect}>
            Reconnect
          </Button>
        )}
        <Button size="small" loading={pinging} onClick={onPing}>
          Ping
        </Button>
        {manageable ? <Tooltip title={status !== 'online' ? '开发机离线，请使用 Reconnect' : restartPending ? '正在重启或等待确认结果' : '检查 Codex 更新并重启 Weacon CLI 和 Agent'}>
          <Button size="small" icon={<ReloadOutlined />} loading={restarting} disabled={restartDisabled} onClick={onRestart}>Restart</Button>
        </Tooltip> : null}
        {manageable ? <Button size="small" type="primary" loading={updating} disabled={cloneRunning || restartPending} onClick={onUpdate}>
          Update
        </Button> : null}
        {manageable ? <Button size="small" icon={<CodeOutlined />} disabled={status !== 'online'} onClick={onShell}>
          Shell
        </Button> : null}
        {manageable ? <Tooltip title="从平台移除这台开发机">
          <Button size="small" type="text" danger icon={<DeleteOutlined />} loading={deleting} disabled={cloneRunning || restartPending} onClick={onDelete}>
            Delete
          </Button>
        </Tooltip> : null}
      </Space>
    </div>
  );
}
