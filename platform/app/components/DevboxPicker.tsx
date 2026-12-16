'use client';

import { Badge, Button, Empty, Space, Spin, Tooltip, Typography } from 'antd';
import Card from 'antd/es/card/Card';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import { BusinessTag } from './BusinessTag';
import type { DeviceUpdate } from '@/module/agents/update-flow';
import { DeviceUpdateBorder } from './DeviceUpdateBorder';

const { Text } = Typography;

export interface DevboxPickerAgent {
  agent_id: string;
  ip: string;
  port: number;
  hostname: string | null;
  name: string | null;
  version: string | null;
  status: string;
  last_report_at: string;
  transport_mode?: string;
  device_type?: 'devbox' | 'local';
  is_default?: boolean;
  default_ai_agent_provider?: string | null;
  access_role?: 'owner' | 'shared';
  is_shared?: boolean;
  owner_name?: string | null;
  shared_teams?: Array<{ id: number; name: string }>;
}

interface DevboxPickerProps {
  agents: DevboxPickerAgent[];
  selectedId: string | null;
  hoveredAgentId: string | null;
  mobile: boolean;
  loading: boolean;
  updatingAll: boolean;
  updating: Record<string, boolean>;
  updates: Record<string, DeviceUpdate | undefined>;
  succeeded: Record<string, boolean>;
  minting: boolean;
  outdatedAgentIds: string[];
  onHover: (agentId: string | null) => void;
  onSelect: (agentId: string) => void;
  onRefresh: () => void;
  onUpdateAll: () => void;
  onAdd: () => void;
}

export function devboxAgentName(agent: DevboxPickerAgent) {
  return agent.name ?? agent.hostname ?? agent.agent_id.slice(0, 8);
}

export function DevboxPicker({
  agents,
  selectedId,
  hoveredAgentId,
  mobile,
  loading,
  updatingAll,
  updating,
  updates,
  succeeded,
  minting,
  outdatedAgentIds,
  onHover,
  onSelect,
  onRefresh,
  onUpdateAll,
  onAdd,
}: DevboxPickerProps) {
  const { mode } = useTheme();
  const s = getSemantic(mode);

  return (
    <div
      style={{
        width: mobile ? 'min(340px, calc(100vw - 40px))' : 340,
        flex: mobile ? undefined : '0 0 340px',
        height: mobile ? 'auto' : '100%',
        maxHeight: mobile ? 'min(560px, calc(100dvh - 64px))' : undefined,
        padding: space[3],
        background: mobile ? undefined : s.bgSider,
        borderInlineEnd: mobile ? undefined : `1px solid ${s.borderSecondary}`,
        display: 'flex',
        flexDirection: 'column',
        gap: space[3],
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          width: '100%',
          display: 'flex',
          flexDirection: mobile ? 'column' : 'row',
          alignItems: mobile ? 'stretch' : 'center',
          justifyContent: 'space-between',
          gap: space[2],
        }}
      >
        <Text strong style={{ fontSize: typography.fontSize.sm }}>
          我的机器
          <Text type="secondary" className="weacon-tabular" style={{ marginInlineStart: space[1] + 2, fontSize: typography.fontSize.xs, fontWeight: 400 }}>
            {agents.length}
          </Text>
        </Text>
        <Space size={space[1]} wrap style={{ justifyContent: 'flex-end' }}>
          <Button type="text" size="small" icon={<ReloadOutlined />} loading={loading} onClick={onRefresh}>
            刷新
          </Button>
          <Tooltip
            title={outdatedAgentIds.length > 0
              ? `有 ${outdatedAgentIds.length} 台开发机存在新版本，建议 Update～`
              : undefined}
          >
            <Badge dot={outdatedAgentIds.length > 0} offset={[-1, 2]}>
              <Button
                size="small"
                aria-label="Update All"
                aria-busy={updatingAll}
                loading={updatingAll}
                disabled={!agents.some(agent => agent.access_role !== 'shared') || Object.values(updating).some(Boolean)}
                onClick={onUpdateAll}
              >
                Update All
              </Button>
            </Badge>
          </Tooltip>
          <Button type="primary" size="small" icon={<PlusOutlined />} loading={minting} onClick={onAdd}>
            新增
          </Button>
        </Space>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {loading && agents.length === 0 ? (
          <div style={{ textAlign: 'center', padding: space[6] }}>
            <Spin />
          </div>
        ) : agents.length === 0 ? (
          <Empty
            description={<Text type="secondary">还没有绑定的机器。点击上方新增。</Text>}
            style={{ padding: space[6], height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}
          />
        ) : (
          <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>
            {agents.map((agent) => {
              const active = agent.agent_id === selectedId;
              const hovered = agent.agent_id === hoveredAgentId;
              const shared = agent.access_role === 'shared';
              const sourceLabel = shared && agent.owner_name ? `From · ${agent.owner_name}` : null;
              return (
                <Card
                  data-device-id={agent.agent_id}
                  aria-busy={updating[agent.agent_id] || undefined}
                  key={agent.agent_id}
                  size="small"
                  onMouseEnter={() => onHover(agent.agent_id)}
                  onMouseLeave={() => onHover(null)}
                  onClick={() => onSelect(agent.agent_id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelect(agent.agent_id);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-pressed={active}
                  aria-label={`${devboxAgentName(agent)}，${agent.status}`}
                  className="weacon-select-card"
                  data-active={active}
                  data-hovered={hovered || undefined}
                  styles={{ body: { padding: `${space[3]}px ${space[3]}px ${space[3] - 2}px` } }}
                >
                  {updating[agent.agent_id] || succeeded[agent.agent_id] ? (
                    <DeviceUpdateBorder
                      key={updates[agent.agent_id]?.actionId ?? 'submitting'}
                      update={updates[agent.agent_id]}
                      succeeded={succeeded[agent.agent_id] === true}
                    />
                  ) : null}
                  <Space direction="vertical" size={space[1] + 2} style={{ width: '100%' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space[2] }}>
                      <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, gap: space[2] }}>
                        <StatusDot status={agent.status} />
                        <Text strong ellipsis style={{ minWidth: 0, fontSize: typography.fontSize.base }}>
                          {devboxAgentName(agent)}
                        </Text>
                        {agent.is_default ? <BusinessTag type="neutral" style={{ flexShrink: 0 }}>默认</BusinessTag> : null}
                        {shared ? <BusinessTag type="neutral" style={{ flexShrink: 0 }}>共享</BusinessTag> : null}
                        {agent.status.toLowerCase() !== 'online' ? (
                          <Text type="secondary" style={{ flexShrink: 0, fontSize: typography.fontSize.xs }}>
                            {STATUS_LABEL[agent.status.toLowerCase()] ?? agent.status}
                          </Text>
                        ) : null}
                      </div>
                      {sourceLabel ? (
                        <Text
                          type="secondary"
                          ellipsis={{ tooltip: sourceLabel }}
                          style={{ maxWidth: '45%', flexShrink: 0, fontSize: typography.fontSize.xs }}
                        >
                          {sourceLabel}
                        </Text>
                      ) : null}
                    </div>
                    {agent.shared_teams?.length ? (
                      <Text type="secondary" ellipsis style={{ fontSize: typography.fontSize.xs }}>
                        {shared ? '通过' : '已共享给'} {agent.shared_teams.map((team) => team.name).join('、')}
                      </Text>
                    ) : null}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space[2], paddingInlineStart: space[3] + 3 }}>
                      <Text
                        type="secondary"
                        ellipsis
                        style={{ minWidth: 0, fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.xs }}
                      >
                        {agent.transport_mode === 'reverse-ws' ? 'WebSocket' : agent.device_type === 'local' ? '反向通道' : `${agent.ip}:${agent.port}`}
                      </Text>
                      <Space size={space[2]} style={{ flexShrink: 0 }}>
                        <BusinessTag type="neutral" compact bordered={false}>
                          {agent.device_type === 'local' ? '本地机器' : 'DevBox'}
                        </BusinessTag>
                        <Tooltip title={outdatedAgentIds.includes(agent.agent_id) ? '有新版本，建议 Update～' : undefined}>
                          <Badge dot={outdatedAgentIds.includes(agent.agent_id)} offset={[4, 0]}>
                            <Text type="secondary" className="weacon-tabular" style={{ fontSize: typography.fontSize.xs }}>
                              {agent.version ? `v${agent.version}` : '—'}
                            </Text>
                          </Badge>
                        </Tooltip>
                      </Space>
                    </div>
                  </Space>
                </Card>
              );
            })}
          </Space>
        )}
      </div>
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = { online: '在线', offline: '离线' };

/** 在线 / 离线 / 异常状态点：颜色 + 文本提示（tooltip 与 aria），不只靠颜色传达。 */
function StatusDot({ status }: { status: string }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const normalized = status.toLowerCase();
  const color = normalized === 'online' ? s.colorSuccess : normalized === 'offline' ? s.textDisabled : s.colorWarningFill;
  const label = STATUS_LABEL[normalized] ?? status;
  return (
    <Tooltip title={label}>
      <span
        className="weacon-status-dot"
        role="img"
        aria-label={label}
        data-pulse={normalized === 'online' || undefined}
        style={{ color }}
      />
    </Tooltip>
  );
}
