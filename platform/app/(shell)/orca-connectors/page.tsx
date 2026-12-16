'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CopyOutlined, DownloadOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App, Button, Card, Empty, Flex, Input, type InputRef, Modal, Popconfirm, Skeleton, Space, Table, Tooltip, Typography } from 'antd';
import type { OrcaConnector, OrcaRegistration } from '@/module/orca/types';
import type { TeamSummary } from '@/module/teams/types';
import { space } from '@/theme/tokens';
import { downloadOrcaPlugin, orcaRegistrationLink } from '../../lib/orcaPlugin';
import { teamApi } from '../../lib/teamApi';
import { useIsMobile } from '../../lib/useIsMobile';
import { useShellHeader } from '../ShellContext';
import { useTeamSpace } from '../TeamSpaceContext';

const { Text } = Typography;

function PluginDownload() {
  const [loading, setLoading] = useState(false);
  const { message } = App.useApp();
  async function download() {
    setLoading(true);
    try { await downloadOrcaPlugin(); }
    catch { message.error('插件下载失败，请刷新页面后重试'); }
    finally { setLoading(false); }
  }
  return <Button icon={<DownloadOutlined />} loading={loading} onClick={download}>下载 Orca 插件</Button>;
}

function RegistrationModal({ registration, team, close, renew, issuing }: {
  registration?: OrcaRegistration; team: string; close: () => void; renew: () => void; issuing: boolean;
}) {
  const { message } = App.useApp();
  const [expired, setExpired] = useState(false);
  const input = useRef<InputRef>(null);
  const link = registration ? orcaRegistrationLink(registration.token) : '';
  useEffect(() => {
    setExpired(false);
    if (!registration) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, registration.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [registration]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // Clipboard API is unavailable on HTTP intranet deployments.
      input.current?.select();
      if (!document.execCommand('copy')) {
        message.warning('请手动复制选中的链接');
        return;
      }
    }
    message.success('注册链接已复制');
  }

  return (
    <Modal open={!!registration} destroyOnHidden title="添加 Orca Bot" onCancel={close} footer={null}>
      <Flex vertical gap={space[4]}>
        <Text>将本机或已配对远端的 Bot 注册到「{team}」。团队成员可查看 Bot 名称、设备名和连接状态。</Text>
        <Flex vertical gap={space[2]}>
          {expired ? (
            <Alert type="warning" showIcon title="注册链接已过期" action={
              <Button type="primary" loading={issuing} onClick={renew}>重新生成</Button>
            } />
          ) : (
            <>
              <Space.Compact block>
                <Input ref={input} aria-label="注册链接" value={link} readOnly onFocus={event => event.target.select()} />
                <Button type="primary" icon={<CopyOutlined />} onClick={copy}>复制链接</Button>
              </Space.Compact>
              <Text type="secondary">链接 10 分钟内有效，仅可使用一次，请勿转发。重新生成会使旧链接失效。</Text>
              {registration && !window.isSecureContext && <Text type="warning">当前为 HTTP 连接，请仅在可信网络使用。</Text>}
            </>
          )}
        </Flex>
        <Flex vertical align="start" gap={space[2]}>
          <Text strong>在 Orca 中连接</Text>
          <Text>打开右侧「Weacon 连接器」，粘贴链接，选择 Orca 环境和 Bot，点击「连接」。使用远端 Bot 时，请先在 Orca 中配对远端设备。</Text>
          <Text type="secondary">首次使用请下载并解压插件，在 Orca 的 Settings → Plugins → Development folders 中添加 weacon-connector 文件夹并批准。</Text>
          <Text type="secondary">如需接收开发任务，连接后请在插件中选择「设置接单」。每单都需要注册人审批。</Text>
          <PluginDownload />
        </Flex>
      </Flex>
    </Modal>
  );
}

function ConnectionStatus({ online }: { online: boolean }) {
  return (
    <Tooltip title="过去 60 秒内收到插件心跳即显示在线">
      <Space size={space[2]}>
        <span className="weacon-status-dot" aria-hidden data-pulse={online}
          style={{ color: online ? 'var(--bx-color-success)' : 'var(--bx-text-disabled)' }} />
        {online ? '在线' : '离线'}
      </Space>
    </Tooltip>
  );
}

function receiving(row: OrcaConnector) {
  return row.receiving ? '可接单' : row.dispatchEnabled ? '接单离线' : '未启用';
}

function lastSeen(row: OrcaConnector) {
  return new Date(row.lastSeenAt).toLocaleString('zh-CN', { hour12: false });
}

function TeamConnectors({ team }: { team: TeamSummary }) {
  const { message } = App.useApp();
  const mobile = useIsMobile();
  const [rows, setRows] = useState<OrcaConnector[]>();
  const [error, setError] = useState('');
  const [registration, setRegistration] = useState<OrcaRegistration>();
  const [issuing, setIssuing] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const writable = team.my_role !== 'observer';

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const list = await teamApi.listOrcaConnectors(team.id, signal);
        if (signal.aborted) return;
        setRows(list);
        setError('');
        const connected = list.find(row => row.id === registration?.id);
        if (connected) {
          setRegistration(undefined);
          message.success(`${connected.name} 已连接到 ${team.name}`);
        }
      } catch (e) {
        if (!signal.aborted) {
          setRows(undefined);
          setError(e instanceof Error ? e.message : '加载连接失败');
        }
      } finally {
        if (!signal.aborted) {
          const waiting = registration && registration.expiresAt > Date.now();
          timer = setTimeout(load, waiting ? 2000 : 15000);
        }
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [team.id, team.name, registration, revision, message]);

  async function add() {
    setIssuing(true);
    try { setRegistration(await teamApi.issueOrcaRegistration(team.id)); }
    catch (e) { message.error(e instanceof Error ? e.message : '生成链接失败'); }
    finally { setIssuing(false); }
  }

  async function remove(id: string) {
    try {
      await teamApi.removeOrcaConnector(team.id, id);
      refresh();
      message.success('已移除连接');
    } catch (e) { message.error(e instanceof Error ? e.message : '移除失败'); }
  }

  function removeButton(row: OrcaConnector) {
    return row.canRemove && (
      <Popconfirm title={`移除「${row.name}」？`} description="重新连接时需要生成新的注册链接。"
        okText="移除" cancelText="取消" onConfirm={() => remove(row.id)}>
        <Button type="text" size="small" danger>移除</Button>
      </Popconfirm>
    );
  }

  const refreshButton = (
    <Tooltip title="刷新"><Button aria-label="刷新连接" icon={<ReloadOutlined />} onClick={refresh} /></Tooltip>
  );
  const connectorActions = writable && (
    <Flex gap={space[2]} wrap>
      <Button type="primary" icon={<PlusOutlined />} loading={issuing} onClick={add}>添加 Bot</Button>
      <PluginDownload />
    </Flex>
  );
  useShellHeader({ title: 'Orca 连接器', actions: mobile ? null : refreshButton }, [refresh, mobile]);

  return (
    <Flex vertical gap={space[4]}>
      {mobile && <Flex justify="space-between" align="center"><Text strong>Orca 连接器</Text>{refreshButton}</Flex>}
      {error && <Alert showIcon type="error" title={error} />}
      <Card title={`${team.name} · Orca Bot`} extra={mobile ? null : connectorActions}>
        {mobile && connectorActions}
        {!rows && !error && <Skeleton active />}
        {rows?.length === 0 && (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={
            <Text type="secondary">{writable ? '团队还没有 Orca Bot，点击「添加 Bot」获取注册链接。' : '团队还没有 Orca Bot。'}</Text>
          } />
        )}
        {mobile && rows?.map(row => (
          <Flex key={row.id} vertical gap={space[1]} style={{ paddingBlock: space[2], overflowWrap: 'anywhere' }}>
            <Flex align="center" justify="space-between" gap={space[2]}>
              <Text strong ellipsis={{ tooltip: row.name }}>{row.name}</Text>
              <ConnectionStatus online={row.online} />
            </Flex>
            <Text>{row.device} · {row.owner} · {receiving(row)}</Text>
            <Flex align="center" justify="space-between" wrap>
              <Text type="secondary" className="weacon-tabular">最近连接 {lastSeen(row)}</Text>
              {removeButton(row)}
            </Flex>
          </Flex>
        ))}
        {!mobile && rows && rows.length > 0 && (
          <Table<OrcaConnector> size="small" dataSource={rows} rowKey="id" pagination={false} scroll={{ x: 680 }}
            columns={[
              { title: 'Bot 名称', dataIndex: 'name', ellipsis: true },
              { title: '设备', dataIndex: 'device', ellipsis: true },
              { title: '注册人', dataIndex: 'owner', ellipsis: true },
              { title: '连接状态', width: 92, render: (_, row) => <ConnectionStatus online={row.online} /> },
              { title: '任务派发', width: 96, render: (_, row) => <Tooltip title="在 Orca 插件中设置接单，每单由注册人审批">{receiving(row)}</Tooltip> },
              { title: '最近连接', width: 180, render: (_, row) => <span className="weacon-tabular">{lastSeen(row)}</span> },
              { title: '操作', width: 72, render: (_, row) => removeButton(row) },
            ]} />
        )}
      </Card>
      {writable && <RegistrationModal registration={registration} team={team.name}
        close={() => setRegistration(undefined)} renew={add} issuing={issuing} />}
    </Flex>
  );
}

export default function OrcaConnectorsPage() {
  const { selectedTeam } = useTeamSpace();
  return selectedTeam ? <TeamConnectors key={selectedTeam.id} team={selectedTeam} /> : <Skeleton active />;
}
