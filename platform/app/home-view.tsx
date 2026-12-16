'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { App, Button, Empty, Popover, Space, Typography } from 'antd';
import { DesktopOutlined, DeleteOutlined } from '@ant-design/icons';
import { withBase } from './lib/basePath';
import { trackClientEvent } from './lib/analytics';
import { bindingDeviceType, buildDevboxBindCommand, type ConnectionType } from './lib/devboxBinding';
import { useIsMobile } from './lib/useIsMobile';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { DevboxDetail } from './components/DevboxDetail';
import { AddDevboxModal } from './components/AddDevboxModal';
import { ReconnectDevboxModal } from './components/ReconnectDevboxModal';
import { DevboxPicker, devboxAgentName, type DevboxPickerAgent } from './components/DevboxPicker';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import type { AgentUpdateStatus } from './lib/agentVersion';
import { useDeviceUpdates } from './lib/useDeviceUpdates';

const { Text, Paragraph } = Typography;

const DEVBOX_KEY_AUTO_REFRESH_SECONDS = 9 * 60;
const MISSING_REPOS_STORAGE_PREFIX = 'weacon:tasks:missing-repos:';
const DEVBOX_PICKER_POPOVER_CLASS = 'weacon-devbox-picker-popover';
const DEVBOX_PICKER_POPOVER_STYLE = `
.${DEVBOX_PICKER_POPOVER_CLASS}{
  max-width:calc(100vw - 16px)!important;
}
.${DEVBOX_PICKER_POPOVER_CLASS} .ant-popover-container{
  max-width:100%;
  overflow:hidden;
  padding:4px;
}
`;

type AgentRow = DevboxPickerAgent;
type BindModalKind = 'add' | 'reconnect';
type PrefilledRepo = { name: string; url: string | null };

function isSameData(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sortAgents(agents: AgentRow[]) {
  return [...agents].sort((left, right) =>
    Number(left.access_role === 'shared') - Number(right.access_role === 'shared')
    || devboxAgentName(left).localeCompare(devboxAgentName(right), 'zh-CN', { numeric: true, sensitivity: 'base' }),
  );
}

export default function HomeView() {
  const { message, modal } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const isMobile = useIsMobile();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { agentUpdateStatus, reportAgentUpdateStatus } = useTeamSpace();

  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const { updates, updating, succeeded, updatingAll, updateAgent, updateAllAgents } = useDeviceUpdates(agents);
  const [pinging, setPinging] = useState<Record<string, boolean>>({});
  const [pingFailed, setPingFailed] = useState<Record<string, boolean>>({});
  const [deleting, setDeleting] = useState<Record<string, boolean>>({});
  const agentsLoadInFlightRef = useRef(false);

  // 「新增 DevBox」：生成中标志 + 待展示的绑定命令行（null = Modal 关闭）。
  const [minting, setMinting] = useState(false);
  const [bindCommand, setBindCommand] = useState<string | null>(null);
  const [bindModalKind, setBindModalKind] = useState<BindModalKind>('add');
  const [bindConnectionType, setBindConnectionType] = useState<ConnectionType>('ws');
  const [bindKeyIssuedAt, setBindKeyIssuedAt] = useState<number | null>(null);
  const [bindKeyRefreshSecondsLeft, setBindKeyRefreshSecondsLeft] = useState(DEVBOX_KEY_AUTO_REFRESH_SECONDS);
  const bindModalOpenRef = useRef(false);
  const mintingRef = useRef(false);
  const autoRefreshStartedForRef = useRef<number | null>(null);
  const autoAddHandledRef = useRef(false);

  // 左右分栏：左侧卡片列表选中的 DevBox（agent_id），右侧渲染其详情。
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [devboxPickerOpen, setDevboxPickerOpen] = useState(false);
  // 卡片 hover 只加强边框，不使用浮起阴影，保持列表紧凑干净。
  const [hoveredAgentId, setHoveredAgentId] = useState<string | null>(null);
  // 深链要展开的 run（作为 initialRun 透传给右侧详情的历史块）。
  const [historyRun, setHistoryRun] = useState<string | null>(null);
  const [prefilledRepos, setPrefilledRepos] = useState<PrefilledRepo[] | null>(null);

  // 深链 ?machine=<id>&run=<actionId>、addReposKey=<session-key> 或历史
  // addReposNotification=<id>：自动选中目标开发机并打开、预填 Add repo。
  const [pendingAgent, setPendingAgent] = useState<string | null>(null);
  const [pendingReconnectAgent, setPendingReconnectAgent] = useState<string | null>(null);
  useEffect(() => {
    const agent = searchParams.get('machine');
    if (agent) {
      setPendingAgent(agent);
      setHistoryRun(searchParams.get('run'));
      if (searchParams.get('reconnect') === '1') setPendingReconnectAgent(agent);
    }
    const addReposKey = searchParams.get('addReposKey');
    if (addReposKey) {
      let cleanupTimer: number | undefined;
      try {
        const serialized = sessionStorage.getItem(`${MISSING_REPOS_STORAGE_PREFIX}${addReposKey}`);
        if (!serialized) throw new Error('待添加仓库信息已失效，请返回任务页重试');
        const parsed = JSON.parse(serialized) as unknown;
        const repos = Array.isArray(parsed)
          ? parsed.flatMap((value): PrefilledRepo[] => {
              if (!value || typeof value !== 'object') return [];
              const repo = value as { name?: unknown; url?: unknown };
              if (typeof repo.name !== 'string' || !repo.name.trim()) return [];
              return [{ name: repo.name, url: typeof repo.url === 'string' ? repo.url : null }];
            })
          : [];
        setPrefilledRepos(repos);
        cleanupTimer = window.setTimeout(() => {
          sessionStorage.removeItem(`${MISSING_REPOS_STORAGE_PREFIX}${addReposKey}`);
        }, 0);
      } catch (error) {
        setPrefilledRepos(null);
        message.error(error instanceof Error ? error.message : '待添加仓库信息无效');
      }
      return () => {
        if (cleanupTimer !== undefined) window.clearTimeout(cleanupTimer);
      };
    }
    const notificationId = Number(searchParams.get('addReposNotification'));
    if (!Number.isSafeInteger(notificationId) || notificationId <= 0) {
      setPrefilledRepos(null);
      return;
    }
    let active = true;
    void fetch(withBase(`/api/notifications/${notificationId}`), { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok || !body.ok) throw new Error(body.error || '读取通知失败');
        const notification = body.notification as { action_type?: unknown; content?: unknown };
        if (notification.action_type !== 'requirement-repos-missing' || typeof notification.content !== 'string') {
          throw new Error('通知不包含待添加仓库');
        }
        const content = JSON.parse(notification.content) as { repos?: unknown };
        const repos = Array.isArray(content.repos)
          ? content.repos.flatMap((value): PrefilledRepo[] => {
              if (!value || typeof value !== 'object') return [];
              const repo = value as { name?: unknown; url?: unknown };
              if (typeof repo.name !== 'string' || !repo.name.trim()) return [];
              return [{ name: repo.name, url: typeof repo.url === 'string' ? repo.url : null }];
            })
          : [];
        if (active) setPrefilledRepos(repos);
      })
      .catch((error: unknown) => {
        if (active) message.error(error instanceof Error ? error.message : String(error));
      });
    return () => { active = false; };
  }, [message, searchParams]);

  const load = useCallback(async (showLoading = false) => {
    if (agentsLoadInFlightRef.current) return;
    agentsLoadInFlightRef.current = true;
    if (showLoading) setLoading(true);
    try {
      const res = await fetch(withBase('/api/agents'), { cache: 'no-store' });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || 'failed to load agents');
      const nextAgents = sortAgents((json.agents ?? []) as AgentRow[]);
      if (json.agentRelease) reportAgentUpdateStatus(json.agentRelease as AgentUpdateStatus);
      // 后台轮询只有实际数据变化时才触发页面更新，避免无意义重渲染。
      setAgents((current) => (isSameData(current, nextAgents) ? current : nextAgents));
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      agentsLoadInFlightRef.current = false;
      setLoading(false);
    }
  }, [message, reportAgentUpdateStatus]);

  useEffect(() => {
    void load(true);
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  // 深链：agents 里出现目标机后自动选中它（只触发一次，随后清 pending）；
  // historyRun 会作为 initialRun 透传给右侧详情，由其历史块加载后自动展开。
  useEffect(() => {
    if (!pendingAgent) return;
    const hit = agents.find((a) => a.agent_id === pendingAgent);
    if (hit) {
      setSelectedId(hit.agent_id);
      setPendingAgent(null);
    }
  }, [pendingAgent, agents]);

  // 默认选中：无选中 / 选中的机器已消失时，回落到第一台（有深链在跑则让它先落位）。
  useEffect(() => {
    if (pendingAgent) return;
    if (agents.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    if (!selectedId || !agents.some((a) => a.agent_id === selectedId)) {
      setSelectedId(agents[0].agent_id);
    }
  }, [agents, selectedId, pendingAgent]);

  // Ping：只反馈成功/失败 toast，不展示 response 内容。成功判定看平台转发结果
  // （agent /action 返回 ok:true 即通）。
  const ping = useCallback(
    async (agentId: string) => {
      setPinging((p) => ({ ...p, [agentId]: true }));
      try {
        const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'ping' }),
        });
        const json = await res.json();
        const body = json.body ?? json;
        if (res.ok && body?.ok) {
          setPingFailed((current) => ({ ...current, [agentId]: false }));
          message.success('Ping 成功');
        } else {
          setPingFailed((current) => ({ ...current, [agentId]: true }));
          message.error(`Ping 失败${body?.error ? `：${body.error}` : ''}`);
        }
      } catch (err) {
        setPingFailed((current) => ({ ...current, [agentId]: true }));
        message.error(`Ping 失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPinging((p) => ({ ...p, [agentId]: false }));
      }
    },
    [message],
  );

  // 新增/刷新 DevBox auth：向平台要一个一次性、10 分钟有效期的绑定 key，
  // 替换 start 命令。弹窗打开期间每 9 分钟自动刷新，也允许用户手动刷新。
  const mintDevboxKey = useCallback(async (
    reason: 'initial' | 'manual' | 'auto' | 'switch',
    requestedType?: ConnectionType,
    requestedModalKind?: BindModalKind,
  ) => {
    if (mintingRef.current) return;
    mintingRef.current = true;
    setMinting(true);
    try {
      const connectionType = requestedType ?? bindConnectionType;
      const modalKind = requestedModalKind ?? bindModalKind;
      const deviceType = bindingDeviceType(connectionType);
      const res = await fetch(withBase('/api/devbox/keys'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceType }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || 'failed to create key');
      if (!json.agentVersion) throw new Error('平台未返回 Agent 目标版本');
      if (reason === 'initial' && modalKind === 'add') trackClientEvent('devbox_bind_started', {
        correlationId: json.bindingId,
        entityType: 'agent',
        properties: { device_type: deviceType, connection_type: connectionType },
      });

      // A refresh may finish after the user closes the modal. The newly minted
      // key can expire unused; never reopen the modal behind the user's back.
      if (reason !== 'initial' && !bindModalOpenRef.current) return;

      const platformUrl = new URL(withBase('/'), window.location.origin).toString().replace(/\/$/, '');
      setBindCommand(buildDevboxBindCommand({
        connectionType, modalKind, platformUrl, agentVersion: json.agentVersion, auth: json.key,
      }));
      setBindModalKind(modalKind);
      setBindConnectionType(connectionType);
      const issuedAt = Date.now();
      bindModalOpenRef.current = true;
      setBindKeyIssuedAt(issuedAt);
      setBindKeyRefreshSecondsLeft(DEVBOX_KEY_AUTO_REFRESH_SECONDS);
      if (reason === 'manual') message.success('auth 已手动刷新，有效期重新计时');
      if (reason === 'auto') message.success('auth 已自动刷新，有效期重新计时');
    } catch (err) {
      const prefix = reason === 'switch' ? '切换连接方式失败'
        : reason === 'auto' ? 'auth 自动刷新失败' : reason === 'manual' ? 'auth 刷新失败' : '创建 auth 失败';
      message.error(`${prefix}：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      mintingRef.current = false;
      setMinting(false);
    }
  }, [bindConnectionType, bindModalKind, message]);

  const addDevbox = useCallback(() => {
    setBindModalKind('add');
    setBindConnectionType('ws');
    return mintDevboxKey('initial', 'ws', 'add');
  }, [mintDevboxKey]);

  // /devbox?add=1 与点击「新增」行为一致：签发绑定 key 后自动打开新增机器弹窗。
  // 参数保留期间只处理一次，避免关闭弹窗后因组件重渲染而再次打开。
  useEffect(() => {
    if (searchParams.get('add') !== '1') {
      autoAddHandledRef.current = false;
      return;
    }
    if (autoAddHandledRef.current) return;
    autoAddHandledRef.current = true;
    void addDevbox();
  }, [addDevbox, searchParams]);

  const reconnectDevbox = useCallback((agentId = selectedId) => {
    const target = agents.find((agent) => agent.agent_id === agentId);
    const connectionType = target?.device_type === 'local' ? 'local'
      : target?.transport_mode === 'reverse-ws' ? 'ws' : 'devbox';
    setBindModalKind('reconnect');
    return mintDevboxKey('initial', connectionType, 'reconnect');
  }, [agents, selectedId, mintDevboxKey]);

  // Task 页的离线提示通过深链带上 reconnect=1；目标机器加载完成后自动选中并打开重连弹窗。
  useEffect(() => {
    if (!pendingReconnectAgent || !agents.some((agent) => agent.agent_id === pendingReconnectAgent)) return;
    setSelectedId(pendingReconnectAgent);
    setPendingReconnectAgent(null);
    void reconnectDevbox(pendingReconnectAgent);
  }, [agents, pendingReconnectAgent, reconnectDevbox]);

  const closeBindModal = useCallback(() => {
    bindModalOpenRef.current = false;
    autoRefreshStartedForRef.current = null;
    setBindCommand(null);
    setBindKeyIssuedAt(null);
    setBindKeyRefreshSecondsLeft(DEVBOX_KEY_AUTO_REFRESH_SECONDS);
  }, []);

  // Modal 生命周期内每秒更新倒计时；第 9 分钟自动换一枚新 key，并从 09:00
  // 重新计时。若恰有手动刷新在进行，本轮 tick 会等请求结束后再尝试。
  useEffect(() => {
    if (bindCommand === null || bindKeyIssuedAt === null) return;

    const tick = () => {
      const refreshAt = bindKeyIssuedAt + DEVBOX_KEY_AUTO_REFRESH_SECONDS * 1000;
      const secondsLeft = Math.max(0, Math.ceil((refreshAt - Date.now()) / 1000));
      setBindKeyRefreshSecondsLeft(secondsLeft);
      if (
        secondsLeft === 0 &&
        autoRefreshStartedForRef.current !== bindKeyIssuedAt &&
        !mintingRef.current
      ) {
        autoRefreshStartedForRef.current = bindKeyIssuedAt;
        void mintDevboxKey('auto');
      }
    };

    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [bindCommand, bindKeyIssuedAt, mintDevboxKey]);

  // 只删平台的 agents 行（不碰子机进程）。删除流程的第②步；也作为「shutdown 明确
  // 失败」时用户二次确认后的强删路径。失败才是真正要报给用户的。
  const deleteAgentRow = useCallback(
    async (agentId: string) => {
      const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}`), {
        method: 'DELETE',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || 'failed to delete devbox');
      message.success('DevBox 已删除');
      void load();
    },
    [message, load],
  );

  // 删除 DevBox：两步，有先后依赖。① 先下发 shutdown action，让子机的 weacon-cli
  // 把整套托管栈（agent + cli）停掉——否则删了库，supervisor 下一次 5s 上报又会把行
  // 重建。② 栈停掉后平台再 DELETE agents 行。
  //
  // 关键：要区分 shutdown「已发起」和「明确失败」——旧实现把 shutdown 的响应整个吞掉，
  // 于是「没被 weacon-cli 托管 / 控制口打不通」这类真失败被当成成功，删了库、进程还
  // 在跑（下次上报又把行重建）。这里改为按响应分类：
  //   · fetch 抛错 → 预期（关停切断了连接），算「已发起」，继续删库；
  //   · body.ok === true → 关停已发起，继续删库；
  //   · 可达但 body.ok === false（如 not supervised by weacon-cli）→ 进程没停，
  //     二次确认后才强删库（并提醒行会被下次上报重建，除非用户手动停掉进程）。
  const deleteDevbox = useCallback(
    (agentId: string) => {
      modal.confirm({
        title: '删除 DevBox',
        icon: <DeleteOutlined />,
        content: '将先停止该 DevBox 上的 Weacon 客户端进程（weacon-agent + weacon-cli），再从平台移除。此操作不可撤销。',
        okText: '删除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: async () => {
          setDeleting((d) => ({ ...d, [agentId]: true }));
          try {
            // ① 停进程栈。分类结果：'initiated' 继续删库；'failed' 需二次确认。
            let shutdown: { outcome: 'initiated' } | { outcome: 'failed'; error: string };
            try {
              const res = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ type: 'shutdown' }),
              });
              // 平台把 agent 的内层结论放在 body.body（{ ok, type, result/error }）。
              const json = (await res.json().catch(() => ({}))) as {
                body?: { ok?: boolean; error?: string };
              };
              const agentResult = json.body ?? {};
              if (agentResult.ok === true) {
                shutdown = { outcome: 'initiated' };
              } else {
                // 可达但关停没成——真失败，进程还在跑。
                shutdown = {
                  outcome: 'failed',
                  error: agentResult.error || `shutdown 未成功（HTTP ${res.status}）`,
                };
              }
            } catch {
              // 预期：agent 进程被杀，连接断开——关停已发起。继续删库。
              shutdown = { outcome: 'initiated' };
            }

            if (shutdown.outcome === 'initiated') {
              // ② 删库。这一步的失败才是真正需要报给用户的。
              await deleteAgentRow(agentId);
              return;
            }

            // shutdown 明确失败：不静默删库（否则行会被下次上报重建，进程还在跑）。
            // 二次确认后才强删，并把原因讲清楚。
            setDeleting((d) => ({ ...d, [agentId]: false }));
            modal.confirm({
              title: '未能停止 DevBox 进程',
              icon: <DeleteOutlined />,
              content: (
                <>
                  <Paragraph style={{ marginBottom: space[2] }}>
                    停止该 DevBox 上的 Weacon 客户端进程失败：{shutdown.error}
                  </Paragraph>
                  <Paragraph type="secondary" style={{ marginBottom: 0 }}>
                    进程可能仍在运行。若此时从平台强制移除，只要该机的 weacon-cli 还活着，
                    下一次上报（约 5s）就会把这条记录重新建出来。建议先在该机执行
                    <Text code> pnpm run cli stop </Text>
                    再删除；或确认要强制移除。
                  </Paragraph>
                </>
              ),
              okText: '仍然强制移除',
              okButtonProps: { danger: true },
              cancelText: '取消',
              onOk: async () => {
                setDeleting((d) => ({ ...d, [agentId]: true }));
                try {
                  await deleteAgentRow(agentId);
                } catch (err) {
                  message.error(err instanceof Error ? err.message : String(err));
                } finally {
                  setDeleting((d) => ({ ...d, [agentId]: false }));
                }
              },
            });
          } catch (err) {
            message.error(err instanceof Error ? err.message : String(err));
          } finally {
            // 走「二次确认」分支时上面已提前清标志；这里再清一次是幂等的。
            setDeleting((d) => ({ ...d, [agentId]: false }));
          }
        },
      });
    },
    [modal, message, deleteAgentRow],
  );

  const selectedAgent = agents.find((a) => a.agent_id === selectedId) ?? null;
  const bindCommands = bindCommand?.split('\n').filter(Boolean) ?? [];

  const devboxPicker = (
    <DevboxPicker
      agents={agents}
      selectedId={selectedId}
      hoveredAgentId={hoveredAgentId}
      mobile={isMobile}
      loading={loading}
      updatingAll={updatingAll}
      updating={updating}
      updates={updates}
      succeeded={succeeded}
      minting={minting}
      outdatedAgentIds={agentUpdateStatus?.outdatedAgentIds ?? []}
      onHover={setHoveredAgentId}
      onSelect={(agentId) => {
        // 用 machine 深链恢复选择；切机时清掉旧机器的一次性指令。
        const params = new URLSearchParams(searchParams.toString());
        params.set('machine', agentId);
        params.delete('run');
        params.delete('reconnect');
        params.delete('addReposKey');
        params.delete('addReposNotification');
        setPendingAgent(null);
        setPendingReconnectAgent(null);
        setHistoryRun(null);
        setPrefilledRepos(null);
        setSelectedId(agentId);
        setDevboxPickerOpen(false);
        router.replace(`/devbox?${params.toString()}`, { scroll: false });
      }}
      onRefresh={() => void load(true)}
      onUpdateAll={() => void updateAllAgents()}
      onAdd={() => {
        setDevboxPickerOpen(false);
        void addDevbox();
      }}
    />
  );

  const devboxPickerAction = isMobile ? (
    <Popover
      placement="bottom"
      trigger="click"
      autoAdjustOverflow
      open={devboxPickerOpen}
      onOpenChange={setDevboxPickerOpen}
      classNames={{ root: DEVBOX_PICKER_POPOVER_CLASS }}
      content={
        <>
          {devboxPicker}
          <style>{DEVBOX_PICKER_POPOVER_STYLE}</style>
        </>
      }
    >
      <Button
        type="text"
        size="small"
        aria-label="选择开发机"
        aria-pressed={devboxPickerOpen}
        icon={<DesktopOutlined />}
        style={{
          background: devboxPickerOpen ? s.bgActive : undefined,
          color: devboxPickerOpen ? s.textPrimary : s.textSecondary,
          flexShrink: 0,
        }}
      />
    </Popover>
  ) : null;

  // 桌面端保持固定左栏；移动端把同一选择器放到详情名称左侧，让详情独占内容宽度。
  // fullBleed：内容区去 padding、去居中限宽，铺满 header 以下整屏，左右两栏各自内部滚动。
  useShellHeader(
    {
      title: '开发机',
      fullBleed: true,
      actions: null,
    },
    [],
  );

  return (
    <>
      <div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
        {/* 桌面端固定左栏；移动端复用到页面 Header 的 Popover。 */}
        {!isMobile ? devboxPicker : null}

        {/* 右栏：占满剩余宽度的选中机详情（action + repos + 内联执行历史），内部滚动 */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            height: '100%',
            overflowY: 'auto',
            overflowX: 'hidden',
            padding: isMobile ? space[3] : space[5],
          }}
        >
          {selectedAgent ? (
            <DevboxDetail
              key={selectedAgent.agent_id}
              agent={selectedAgent}
              devboxPickerAction={devboxPickerAction}
              reconnectVisible={selectedAgent.status.toLowerCase() === 'offline' || pingFailed[selectedAgent.agent_id] === true}
              onReconnect={() => void reconnectDevbox()}
              onPing={() => void ping(selectedAgent.agent_id)}
              onUpdate={() => void updateAgent(selectedAgent.agent_id)}
              onDelete={() => deleteDevbox(selectedAgent.agent_id)}
              pinging={pinging[selectedAgent.agent_id]}
              updating={updating[selectedAgent.agent_id]}
              deviceUpdate={updates[selectedAgent.agent_id]}
              deleting={deleting[selectedAgent.agent_id]}
              onNameSaved={(name) =>
                setAgents((current) =>
                  sortAgents(current.map((item) => (item.agent_id === selectedAgent.agent_id ? { ...item, name } : item))),
                )
              }
              onDefaultChanged={(isDefault) => {
                setAgents((current) => current.map((item) => ({
                  ...item,
                  is_default: isDefault && item.agent_id === selectedAgent.agent_id,
                })));
              }}
              initialRun={historyRun}
              initialAddRepos={prefilledRepos}
            />
          ) : (
            <Empty
              description={
                <Text type="secondary">
                  {agents.length === 0
                    ? '新增 DevBox 后，这里会展示机器详情、仓库和执行记录。'
                    : isMobile
                      ? '从顶部选择一台 DevBox 查看详情'
                      : '从左侧选择一台 DevBox 查看详情'}
                </Text>
              }
              style={{ padding: space[8] }}
            />
          )}
        </div>
      </div>

      <AddDevboxModal
        open={bindCommand !== null && bindModalKind === 'add'}
        commands={bindModalKind === 'add' ? bindCommands : []}
        refreshing={minting}
        refreshSecondsLeft={bindKeyRefreshSecondsLeft}
        connectionType={bindConnectionType}
        onConnectionTypeChange={(connectionType) => {
          void mintDevboxKey('switch', connectionType);
        }}
        onClose={closeBindModal}
        onRefresh={() => void mintDevboxKey('manual')}
      />
      <ReconnectDevboxModal
        open={bindCommand !== null && bindModalKind === 'reconnect'}
        commands={bindModalKind === 'reconnect' ? bindCommands : []}
        refreshing={minting}
        refreshSecondsLeft={bindKeyRefreshSecondsLeft}
        connectionType={bindConnectionType}
        onClose={closeBindModal}
        onRefresh={() => void mintDevboxKey('manual')}
      />
    </>
  );
}
