'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { App, Button, Popconfirm, Space, Switch, Table, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { DeleteOutlined, ReloadOutlined } from '@ant-design/icons';
import { withBase } from '../lib/basePath';
import { space, typography } from '@/theme/tokens';

const { Text } = Typography;

export interface DevboxPortRow {
  address: string;
  port: number;
  pid: number;
  process: string;
  command: string;
  user?: string;
  protected: boolean;
  protectionReason?: string;
}

export interface DevboxPortsProps {
  agentId: string;
  /** DevBox 可达 IP；监听在通配地址时用它组成对用户有意义的 ip:port。 */
  agentIp: string;
  pollIntervalMs?: number;
  /** 侧栏等窄空间只展示端点与操作。 */
  compact?: boolean;
}

function reachableEndpoint(row: DevboxPortRow, agentIp: string): string {
  const wildcard = row.address === '*' || row.address === '0.0.0.0' || row.address === '::';
  const host = wildcard ? agentIp : row.address;
  return host.includes(':') ? `[${host}]:${row.port}` : `${host}:${row.port}`;
}

function isLocalPort(row: DevboxPortRow): boolean {
  const address = row.address.trim().toLowerCase();
  return address === 'localhost' || address === '127.0.0.1' || address === '::1';
}

/** 可独立复用的 DevBox 监听端口表：自带加载、轮询、终止进程与反馈。 */
export function DevboxPorts({ agentId, agentIp, pollIntervalMs = 5000, compact = false }: DevboxPortsProps) {
  const { message } = App.useApp();
  const [ports, setPorts] = useState<DevboxPortRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [killing, setKilling] = useState<number | null>(null);
  const [showLocalPorts, setShowLocalPorts] = useState(false);

  const loadPorts = useCallback(async (foreground = false) => {
    if (foreground) setLoading(true);
    try {
      const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'port-list' }),
        cache: 'no-store',
        signal: AbortSignal.timeout(8_000),
      });
      const json = await res.json();
      const body = json.body ?? json;
      if (!body?.ok) throw new Error(body?.error || `端口探测失败（status ${json.status ?? res.status}）`);
      setPorts((body.result?.ports ?? []) as DevboxPortRow[]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (foreground) setLoading(false);
    }
  }, [agentId]);

  const killPort = useCallback(async (row: DevboxPortRow) => {
    setKilling(row.pid);
    try {
      const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'port-kill', payload: { pid: row.pid, port: row.port } }),
      });
      const json = await res.json();
      const body = json.body ?? json;
      if (!body?.ok) throw new Error(body?.error || `终止失败（status ${json.status ?? res.status}）`);
      message.success(`已向进程 ${row.pid} 发送 SIGTERM`);
      await loadPorts();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setKilling(null);
    }
  }, [agentId, loadPorts, message]);

  useEffect(() => {
    setPorts([]);
    setError(null);
    void loadPorts(true);
    const timer = setInterval(() => void loadPorts(), pollIntervalMs);
    return () => clearInterval(timer);
  }, [agentId, loadPorts, pollIntervalMs]);

  const localPortCount = useMemo(() => ports.filter(isLocalPort).length, [ports]);
  const visiblePorts = useMemo(
    () => (showLocalPorts ? ports : ports.filter((port) => !isLocalPort(port))),
    [ports, showLocalPorts],
  );

  const columns: ColumnsType<DevboxPortRow> = useMemo(() => {
    const endpointColumn: ColumnsType<DevboxPortRow>[number] = {
      title: 'IP + Port',
      key: 'endpoint',
      width: compact ? undefined : 190,
      render: (_, row) => (
        <Tooltip title={`监听地址：${row.address}`}>
          <Text copyable style={{ fontFamily: typography.fontFamilyCode }}>
            {reachableEndpoint(row, agentIp)}
          </Text>
        </Tooltip>
      ),
    };
    const actionColumn: ColumnsType<DevboxPortRow>[number] = {
      title: '操作',
      key: 'action',
      align: 'right',
      width: 84,
      render: (_, row) => (
        <Tooltip title={row.protected ? row.protectionReason : undefined}>
          <span>
            <Popconfirm
              title={`终止进程 ${row.process || row.pid}？`}
              description={`将向 PID ${row.pid}（端口 ${row.port}）发送 SIGTERM，请确认该进程可以停止。`}
              okText="确认终止"
              cancelText="取消"
              okButtonProps={{ danger: true, loading: killing === row.pid }}
              disabled={row.protected}
              onConfirm={() => void killPort(row)}
            >
              <Button
                type="text"
                danger
                size="small"
                icon={<DeleteOutlined />}
                aria-label={`终止端口 ${row.port} 的进程`}
                disabled={row.protected}
                loading={killing === row.pid}
              >
                Kill
              </Button>
            </Popconfirm>
          </span>
        </Tooltip>
      ),
    };

    if (compact) return [endpointColumn, actionColumn];
    return [
      endpointColumn,
      {
        title: '进程',
        key: 'process',
        width: 180,
        render: (_, row) => (
          <Space direction="vertical" size={0}>
            <Text>{row.process || '未知进程'}</Text>
            <Text type="secondary" style={{ fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.xs }}>
              PID {row.pid}{row.user ? ` · ${row.user}` : ''}
            </Text>
          </Space>
        ),
      },
      {
        title: '命令行',
        dataIndex: 'command',
        ellipsis: { showTitle: false },
        render: (command: string) => (
          <Tooltip title={command} placement="topLeft">
            <Text style={{ fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.sm }}>
              {command || '-'}
            </Text>
          </Tooltip>
        ),
      },
      actionColumn,
    ];
  }, [agentIp, compact, killPort, killing]);

  return (
    <div>
      <div
        style={{
          width: '100%',
          display: 'flex',
          flexDirection: compact ? 'column' : 'row',
          alignItems: compact ? 'stretch' : 'center',
          justifyContent: 'space-between',
          gap: space[2],
          marginBottom: space[2],
        }}
      >
        <Text strong>端口占用</Text>
        <Space size={space[2]} wrap style={{ justifyContent: compact ? 'space-between' : undefined }}>
          <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
            {visiblePorts.length} 个监听端口
            {!showLocalPorts && localPortCount > 0 ? ` · 已隐藏 ${localPortCount} 个本地端口` : ''}
            {' · '}auto-refresh {Math.round(pollIntervalMs / 1000)}s
          </Text>
          <Space size={space[1]}>
            <Text type="secondary" style={{ fontSize: typography.fontSize.xs, whiteSpace: 'nowrap' }}>
              本地端口
            </Text>
            <Switch
              size="small"
              checked={showLocalPorts}
              aria-label="显示本地端口"
              onChange={setShowLocalPorts}
            />
          </Space>
          <Button
            type="text"
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            aria-label="刷新端口占用"
            onClick={() => void loadPorts(true)}
          />
        </Space>
      </div>
      {error ? (
        <Text type="danger" style={{ fontSize: typography.fontSize.sm }}>{error}</Text>
      ) : (
        <Table<DevboxPortRow>
          rowKey={(row) => `${row.pid}:${row.address}:${row.port}`}
          columns={columns}
          dataSource={visiblePorts}
          pagination={false}
          size="small"
          loading={loading && ports.length === 0}
          scroll={compact ? undefined : { x: 760 }}
          locale={{ emptyText: '当前没有探测到 TCP 监听端口' }}
        />
      )}
    </div>
  );
}
