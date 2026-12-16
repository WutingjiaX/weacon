'use client';

// Weacon Platform — 常驻应用外壳 layout
// ===========================================================================
// (shell) 路由组的布局，包住 /devbox、/tasks 等页面。AppShell 在这里渲染，
// Next 在同组页面间跳转时**保持 layout 挂载**（只换 children），所以左导航、左下
// user 块、通知/主题图标都常驻——跨页跳转不再重挂载、不闪烁。
//
//   - me 只在这里 fetch 一次（不随页面切换重取）。
//   - activeKey / 默认 title 按 usePathname() 推导（见 nav.tsx pageMetaFromPath）。
//   - 每页把自己的业务按钮(actions)和(可选)动态 title 经 ShellContext 上递到顶栏。
// ===========================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App, Badge, theme as antdTheme } from 'antd';
import { usePathname, useRouter } from 'next/navigation';
import { withBase } from '../lib/basePath';
import { recoverWeaconLogin } from '../login/session';
import { ApprovalCountContext, usePersonalApprovalCount } from '../lib/approvalCount';
import { NotificationProvider } from '../lib/NotificationContext';
import { AppShell, type ShellUser } from '../components/AppShell';
import { TeamSpaceSwitcher } from '../components/TeamSpaceSwitcher';
import { teamApi } from '../lib/teamApi';
import type { TeamSummary } from '@/module/teams/types';
import { BEFORE_TEAM_SCOPE_CHANGE_EVENT, type BeforeTeamScopeChangeDetail, NAV_ITEMS, useNav, pageMetaFromPath } from '../nav';
import { ShellContext, type ShellHeader } from './ShellContext';
import { TeamSpaceContext, type TeamScope } from './TeamSpaceContext';
import { startAnalyticsEngagement, trackClientEvent } from '../lib/analytics';
import type { AgentUpdateStatus } from '../lib/agentVersion';

export default function ShellLayout({ children }: { children: React.ReactNode }) {
  const { message } = App.useApp();
  const { token: antdToken } = antdTheme.useToken();
  const onNavSelect = useNav();
  const pathname = usePathname();
  const router = useRouter();

  const [me, setMe] = useState<ShellUser | null>(null);
  const approvals = usePersonalApprovalCount(me?.id);
  const [userLoading, setUserLoading] = useState(true);
  const [agentUpdateStatus, setAgentUpdateStatus] = useState<AgentUpdateStatus | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [teamScope, setTeamScope] = useState<TeamScope>({ kind: 'personal' });
  const [teamScopeReady, setTeamScopeReady] = useState(false);
  const [teamsLoading, setTeamsLoading] = useState(false);
  // 切换器只等待首次团队列表，后台刷新继续展示当前空间。
  const [teamListReady, setTeamListReady] = useState(false);
  // 保存用户最后一次明确选择。团队列表的瞬时空响应只能影响当前展示，不能覆盖该意图。
  const desiredTeamScopeRef = useRef<TeamScope>({ kind: 'personal' });
  const confirmedTeamScopeRef = useRef<TeamScope>({ kind: 'personal' });
  const teamScopeWriteRef = useRef<Promise<void>>(Promise.resolve());
  const teamScopeVersionRef = useRef(0);
  const teamRefreshIdRef = useRef(0);
  // 页面经 context 上递的顶栏内容（title 可覆盖默认，actions 是本页业务按钮）。
  const [header, setHeader] = useState<ShellHeader>({ title: '' });

  // me 只取一次，跨页常驻（切页不重取、不闪烁）。
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(withBase('/api/auth/me'), { cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!res.ok) {
          if (res.status === 401) recoverWeaconLogin();
          return;
        }
        const json = await res.json();
        if (!controller.signal.aborted && json.ok) {
          setMe(json.user as ShellUser);
          setAgentUpdateStatus((json.agentRelease as AgentUpdateStatus | null) ?? null);
        }
      } catch {
        // 拿不到资料不影响主功能
      } finally {
        if (!controller.signal.aborted) setUserLoading(false);
      }
    })();
    return () => controller.abort();
  }, []);

  const selectTeamScope = useCallback(
    (next: TeamScope) => {
      if (JSON.stringify(desiredTeamScopeRef.current) === JSON.stringify(next)) return;
      const proceed = () => {
        const version = ++teamScopeVersionRef.current;
        desiredTeamScopeRef.current = next;
        setTeamScope(next);
        const write = teamScopeWriteRef.current.then(async () => {
          const response = await fetch(withBase('/api/user/settings'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ selectedTeamId: next.kind === 'team' ? next.teamId : null }),
          });
          if (!response.ok) throw new Error(`保存团队空间失败（${response.status}）`);
          confirmedTeamScopeRef.current = next;
        });
        teamScopeWriteRef.current = write.catch(() => undefined);
        void write.catch(async () => {
          // 旧请求失败时不能覆盖用户之后的新选择；最新请求失败则回滚到最后一次落库成功的状态。
          if (version !== teamScopeVersionRef.current) return;
          let confirmed = confirmedTeamScopeRef.current;
          try {
            // POST 可能已经落库但响应在途中丢失；重新读取 DB，避免错误回滚到旧值。
            const response = await fetch(withBase('/api/user/settings'), { cache: 'no-store' });
            if (response.ok) {
              const body = await response.json() as { settings?: { selectedTeamId?: number | null } };
              const teamId = body.settings?.selectedTeamId;
              confirmed = Number.isSafeInteger(teamId) && Number(teamId) > 0
                ? { kind: 'team', teamId: Number(teamId) }
                : { kind: 'personal' };
              confirmedTeamScopeRef.current = confirmed;
            }
          } catch {
            // DB 状态暂时不可读时使用最近一次收到成功响应的选择。
          }
          if (version !== teamScopeVersionRef.current) return;
          desiredTeamScopeRef.current = confirmed;
          setTeamScope(confirmed);
          message.error('团队空间保存失败，已恢复之前的选择');
        });
      };
      const event = new CustomEvent<BeforeTeamScopeChangeDetail>(BEFORE_TEAM_SCOPE_CHANGE_EVENT, { cancelable: true, detail: { proceed } });
      if (window.dispatchEvent(event)) proceed();
    },
    [message],
  );

  const refreshTeams = useCallback(async () => {
    if (!me) return;
    const refreshId = ++teamRefreshIdRef.current;
    setTeamsLoading(true);
    try {
      const rows = await teamApi.list();
      if (refreshId !== teamRefreshIdRef.current) return;
      setTeams(rows);
      const desired = desiredTeamScopeRef.current;
      const selected = desired.kind === 'team'
        ? rows.find((team) => team.id === desired.teamId && !team.archived_at)
        : null;
      // 已退出或已归档的团队降级到个人空间，但不破坏持久化选择。这样瞬时空列表、
      // 身份数据短暂不同步等情况恢复后，仍可自动回到用户原先选择的团队。
      setTeamScope(desired.kind === 'personal' || selected ? desired : { kind: 'personal' });
    } catch {
      // Team metadata is additive; a transient failure must not block DevBox/tasks.
      // 保留上一次成功结果和当前 scope，网络错误不应表现成空间切换。
    } finally {
      if (refreshId === teamRefreshIdRef.current) {
        setTeamsLoading(false);
        setTeamListReady(true);
      }
    }
  }, [me]);

  useEffect(() => {
    if (!me) return;
    void (async () => {
      let restored: TeamScope = { kind: 'personal' };
      try {
        const response = await fetch(withBase('/api/user/settings'), { cache: 'no-store' });
        if (response.ok) {
          const body = await response.json() as { settings?: { selectedTeamId?: number | null } };
          const teamId = body.settings?.selectedTeamId;
          if (Number.isSafeInteger(teamId) && Number(teamId) > 0) {
            restored = { kind: 'team', teamId: Number(teamId) };
          }
        }
      } catch {
        // 配置读取失败时仅在本次加载降级到个人空间。
      }
      desiredTeamScopeRef.current = restored;
      confirmedTeamScopeRef.current = restored;
      setTeamScope(restored);
      setTeamScopeReady(true);
      await refreshTeams();
    })();
  }, [me, refreshTeams]);

  const acceptCreatedTeam = useCallback(
    (team: TeamSummary) => {
      setTeams((current) => [team, ...current.filter((item) => item.id !== team.id)]);
      selectTeamScope({ kind: 'team', teamId: team.id });
    },
    [selectTeamScope],
  );

  const logout = useCallback(async () => {
    setLoggingOut(true);
    try {
      await fetch(withBase('/api/auth/logout'), { method: 'POST' });
    } finally {
      window.location.assign(withBase('/login'));
    }
  }, []);

  const meta = useMemo(() => pageMetaFromPath(pathname ?? '/devbox'), [pathname]);
  useEffect(() => {
    const previous = window.sessionStorage.getItem('weacon.analytics.page');
    trackClientEvent('page_viewed', { pageName: meta.key, properties: { referrer_page: previous } });
    window.sessionStorage.setItem('weacon.analytics.page', meta.key);
  }, [meta.key]);
  useEffect(() => startAnalyticsEngagement(meta.key), [meta.key]);
  const { navItems, collapsedNavItems } = useMemo(
    () => {
      const scopedItems = teamScope.kind === 'team'
        ? NAV_ITEMS
        : NAV_ITEMS?.filter((item) => item && !['requirements', 'team-space'].includes(String(item.key)));
      const enabled = (key: string) => {
        if (key === 'super-admin') return me?.isSuperAdmin;
        if (key === 'bots' || key === 'team-bots') return me?.integrations?.bots;
        if (key === 'orca-connectors') return me?.integrations?.orca;
        return true;
      };
      const visibleItems = scopedItems?.filter(item => item && enabled(String(item.key))).map(item =>
        item && 'children' in item ? {
          ...item, children: (item.children ?? []).filter(child => child && enabled(String(child.key))),
        } : item);
      const withUpdateDot = (collapsed: boolean) => visibleItems?.map((item) => {
        if (item?.key === 'approvals' && approvals.count && 'icon' in item) {
          const label = `审批中心，${approvals.count} 条待我审批`;
          const color = antdToken.colorWarning;
          return collapsed ? {
            ...item, title: label, icon: <Badge dot offset={[0, 6]} color={color} aria-label={label}>{item.icon}</Badge>,
          } : {
            ...item, label: <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              审批中心<Badge count={approvals.count} color={antdToken.colorWarningBg} style={{ color }} size="small" title={label} />
            </span>,
          };
        }
        if (!item || item.key !== 'devbox' || !agentUpdateStatus?.outdatedCount) return item;
        const icon = 'icon' in item ? item.icon : null;
        const label = 'label' in item ? item.label : null;
        const updateDot = (
          <span
            aria-label="Agent 有新版本"
            style={{
              position: 'absolute',
              top: 4,
              right: 6,
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: antdToken.colorError,
              boxShadow: `0 0 0 1px ${antdToken.colorBgContainer}`,
              zIndex: 1,
              pointerEvents: 'none',
            }}
          />
        );
        if (collapsed) {
          return {
            ...item,
            icon: (
              <>
                {updateDot}
                <span style={{ display: 'inline-flex', lineHeight: 1 }}>{icon}</span>
              </>
            ),
          };
        }
        return {
          ...item,
          // Keep Ant Menu's icon as a single, direct sibling of its title span
          // while expanded, so its built-in inline title margin still applies.
          label: (
            <>
              {label}
              {updateDot}
            </>
          ),
        };
      });
      return {
        navItems: withUpdateDot(false),
        collapsedNavItems: withUpdateDot(true),
      };
    },
    [approvals.count, antdToken.colorWarningBg, antdToken.colorWarning, agentUpdateStatus?.outdatedCount, antdToken.colorBgContainer, antdToken.colorError, me?.isSuperAdmin, me?.integrations, teamScope.kind],
  );

  const reportAgentUpdateStatus = useCallback((status: AgentUpdateStatus) => {
    setAgentUpdateStatus((current) => {
      if (
        current
        && current.targetVersion === status.targetVersion
        && current.outdatedCount === status.outdatedCount
        && current.totalAgentCount === status.totalAgentCount
        && current.outdatedAgentIds.length === status.outdatedAgentIds.length
        && current.outdatedAgentIds.every((agentId, index) => agentId === status.outdatedAgentIds[index])
      ) {
        return current;
      }
      return status;
    });
  }, []);

  useEffect(() => {
    if (
      teamScopeReady &&
      teamScope.kind === 'personal' &&
      (
        (meta.key === 'requirements' && !new URL(window.location.href).searchParams.get('requirement'))
        || meta.key === 'repositories'
        || meta.key === 'scripts'
        || meta.key === 'teams'
        || (meta.key === 'team-config' && !new URL(window.location.href).searchParams.has('configShare'))
        || meta.key === 'team-digital-employees'
        || meta.key === 'orca-connectors'
        // Let the server show an explicit error for invalid links; it validates IDs and access.
        || (meta.key === 'team-bots' && !new URL(window.location.href).searchParams.has('team'))
        || meta.key === 'team-agents'
        || meta.key === 'repository-templates'
      )
    ) {
      router.replace('/devbox');
    }
  }, [meta.key, router, teamScope.kind, teamScopeReady]);
  const ctx = useMemo(() => ({ setHeader }), []);
  const selectedTeam =
    teamScope.kind === 'team' ? teams.find((team) => team.id === teamScope.teamId && !team.archived_at) || null : null;
  const teamContext = useMemo(
    () => ({
      user: me,
      teams,
      scope: teamScope,
      loading: teamsLoading,
      scopeReady: teamScopeReady,
      selectedTeam,
      selectScope: selectTeamScope,
      refreshTeams,
      acceptCreatedTeam,
      agentUpdateStatus,
      reportAgentUpdateStatus,
    }),
    [me, teams, teamScope, teamScopeReady, teamsLoading, selectedTeam, selectTeamScope, refreshTeams, acceptCreatedTeam, agentUpdateStatus, reportAgentUpdateStatus],
  );

  return (
    <NotificationProvider ownerSsoId={me?.id ?? null}>
      <TeamSpaceContext.Provider value={teamContext}>
        <ShellContext.Provider value={ctx}>
          <AppShell
            navItems={navItems}
            collapsedNavItems={collapsedNavItems}
            activeKey={meta.key}
            onNavSelect={onNavSelect}
            title={header.title || meta.title}
            actions={header.actions}
            rightPanel={header.rightPanel}
            fullBleed={header.fullBleed}
            user={me}
            teamSwitcher={me || userLoading ? (collapsed, placement) => (
              <TeamSpaceSwitcher
                teams={teams}
                scope={teamScope}
                collapsed={collapsed}
                placement={placement}
                ready={teamScopeReady && teamListReady}
                onChange={selectTeamScope}
                onCreated={acceptCreatedTeam}
              />
            ) : undefined}
            onLogout={() => void logout()}
            loggingOut={loggingOut}
          >
            <ApprovalCountContext.Provider value={approvals}>{children}</ApprovalCountContext.Provider>
          </AppShell>
        </ShellContext.Provider>
      </TeamSpaceContext.Provider>
    </NotificationProvider>
  );
}
