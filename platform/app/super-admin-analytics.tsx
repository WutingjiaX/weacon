'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ReloadOutlined } from '@ant-design/icons';
import {
  Alert,
  Avatar,
  Button,
  Card,
  Col,
  Empty,
  Progress,
  Row,
  Segmented,
  Select,
  Skeleton,
  Space,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  BOT_CARD_TYPES,
  BOT_PROVIDERS,
  type BotAnalyticsBreakdown,
  type BotAnalyticsCardType,
  type BotAnalyticsDays,
  type BotAnalyticsFilters,
  type BotAnalyticsMetrics,
  type BotAnalyticsProvider,
  type BotAnalyticsReport,
  type BotAnalyticsTrendPoint,
  type ProductAnalyticsModule,
  type ProductAnalyticsDaily,
  type ProductAnalyticsTab,
  type ProductAnalyticsUser,
} from '@/module/analytics/types';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space } from '@/theme/tokens';
import { fmtLocalTime } from './lib/datetime';
import { superAdminApi } from './lib/superAdminApi';

const { Text } = Typography;
const CARD_LABELS: Record<string, string> = {
  subagent_resumed: '子会话续接',
  chat_completed: '对话完成',
  chat_failed: '对话失败',
  collaboration_requested: '协同请求',
  scheduled_task_triggered: '定时任务触发',
  user_attention_required: '等待回答',
  orchestrator_approval_requested: '数字员工派单审批',
  unknown: '未知类型',
};
const PROVIDER_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  dsh: 'DeepSeek Harness',
  codex: 'Codex',
  traex: 'TraeX',
};
const PAGE_LABELS: Record<string, string> = {
  devbox: '开发机', tasks: '任务', approvals: '审批中心', 'scheduled-tasks': '定时任务', requirements: '需求空间',
  teams: '人员管理', 'team-config': '团队配置', 'collaboration-config': '协同配置（历史）', scripts: '脚本管理',
  'team-digital-employees': '数字员工',
  'orca-connectors': 'Orca 连接器',
  repositories: '脚本配置', 'repository-templates': '仓库模板', settings: '个人设置',
  'super-admin': '超级管理员',
};
const TAB_LABELS: Record<string, string> = {
  file: 'Worktree', worktree: 'Worktree', script: 'Script', port: 'Port', git: 'Git', shell: 'Shell', lineage: '调用链',
};

function percent(value: number | null): string {
  return value == null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function duration(value: number | null): string {
  if (value == null) return '—';
  const seconds = Math.round(value / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function delta(current: number | null, previous: number | null, rate = false): { text: string; color?: string } {
  if (current == null) return { text: '当前范围无发送数据' };
  if (previous == null) return { text: '上期无发送数据' };
  if (previous === 0) return { text: current === 0 ? '与上期持平' : '上期无数据' };
  const value = rate ? (current - previous) * 100 : ((current - previous) / previous) * 100;
  const suffix = rate ? 'pp' : '%';
  return { text: `${value >= 0 ? '+' : ''}${value.toFixed(1)}${suffix} 较上期`, color: value >= 0 ? 'var(--bx-color-success)' : 'var(--bx-color-error)' };
}

function MetricCard({
  title,
  value,
  previous,
  tooltip,
  rate = false,
}: {
  title: string;
  value: number | null;
  previous: number | null;
  tooltip: string;
  rate?: boolean;
}) {
  const comparison = delta(value, previous, rate);
  return (
    <Card size="small" style={{ height: '100%' }}>
      <Tooltip title={tooltip}>
        <Statistic
          title={title}
          value={value == null ? '—' : rate ? value * 100 : value}
          precision={value == null ? undefined : rate ? 1 : 0}
          suffix={value == null ? undefined : rate ? '%' : undefined}
        />
      </Tooltip>
      <Text style={{ color: comparison.color }} type={comparison.color ? undefined : 'secondary'}>{comparison.text}</Text>
    </Card>
  );
}

function Funnel({ metrics }: { metrics: BotAnalyticsMetrics }) {
  const steps = [
    { label: '飞书接受', value: metrics.sent, percent: metrics.sent > 0 ? 100 : 0 },
    { label: '原始点击', value: metrics.clicked, percent: (metrics.rawCtr ?? 0) * 100 },
    { label: '有效打开', value: metrics.landed, percent: (metrics.effectiveCtr ?? 0) * 100 },
  ];
  return (
    <Row gutter={[16, 16]}>
      {steps.map((step) => (
        <Col xs={24} md={8} key={step.label}>
          <div style={{ padding: space[3], border: '1px solid var(--bx-border-secondary)', borderRadius: radius.md }}>
            <Space style={{ width: '100%', justifyContent: 'space-between' }}>
              <Text>{step.label}</Text>
              <Text strong>{step.value.toLocaleString()}</Text>
            </Space>
            <Progress percent={Number(step.percent.toFixed(1))} showInfo={step.label !== '飞书接受'} size="small" />
          </div>
        </Col>
      ))}
    </Row>
  );
}

function TrendChart({ rows }: { rows: BotAnalyticsTrendPoint[] }) {
  const { mode } = useTheme();
  const colors = getSemantic(mode);
  if (rows.every((row) => row.sent === 0)) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前筛选范围暂无推送数据" />;
  const width = 840;
  const height = 230;
  const top = 18;
  const bottom = 40;
  const chartHeight = height - top - bottom;
  const slot = width / Math.max(rows.length, 1);
  const maxSent = Math.max(...rows.map((row) => row.sent), 1);
  const point = (row: BotAnalyticsTrendPoint, index: number, key: 'rawCtr' | 'effectiveCtr') => {
    const x = slot * index + slot / 2;
    const y = top + chartHeight * (1 - (row[key] ?? 0));
    return `${x},${y}`;
  };
  return (
    <div style={{ overflowX: 'auto' }}>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', minWidth: 680, display: 'block' }} role="img" aria-label="Bot 推送每日趋势">
        <line x1="0" y1={top + chartHeight} x2={width} y2={top + chartHeight} stroke={colors.border} />
        {rows.map((row, index) => {
          const barHeight = chartHeight * row.sent / maxSent;
          const x = slot * index + slot * 0.22;
          return (
            <g key={row.date}>
              <rect x={x} y={top + chartHeight - barHeight} width={slot * 0.56} height={barHeight} rx="3" fill={colors.controlSelectedBg}>
                <title>{`${row.date}：发送 ${row.sent}，原始 CTR ${percent(row.rawCtr)}，有效 CTR ${percent(row.effectiveCtr)}`}</title>
              </rect>
              <text x={slot * index + slot / 2} y={height - 12} textAnchor="middle" fontSize="10" fill={colors.textTertiary}>{row.date.slice(5)}</text>
            </g>
          );
        })}
        <polyline points={rows.map((row, index) => point(row, index, 'rawCtr')).join(' ')} fill="none" stroke={colors.colorInfo} strokeWidth="2" />
        <polyline points={rows.map((row, index) => point(row, index, 'effectiveCtr')).join(' ')} fill="none" stroke={colors.colorSuccess} strokeWidth="2" />
      </svg>
      <Space size={18} style={{ width: '100%', justifyContent: 'center' }}>
        <Text type="secondary">柱：发送数</Text>
        <Text style={{ color: colors.colorInfo }}>— 原始点击率</Text>
        <Text style={{ color: colors.colorSuccess }}>— 有效点击率</Text>
      </Space>
    </div>
  );
}

function aggregateModules(rows: ProductAnalyticsModule[]): ProductAnalyticsModule[] {
  const grouped = new Map<string, ProductAnalyticsModule>();
  for (const row of rows) {
    const current = grouped.get(row.pageName);
    grouped.set(row.pageName, {
      ssoId: '', pageName: row.pageName,
      entries: (current?.entries ?? 0) + row.entries,
      engagementMs: (current?.engagementMs ?? 0) + row.engagementMs,
    });
  }
  return [...grouped.values()].sort((left, right) => right.entries - left.entries);
}

function aggregateTabs(rows: ProductAnalyticsTab[]): ProductAnalyticsTab[] {
  const grouped = new Map<string, ProductAnalyticsTab>();
  for (const row of rows) {
    const current = grouped.get(row.tabName);
    grouped.set(row.tabName, {
      ssoId: '', tabName: row.tabName,
      selections: (current?.selections ?? 0) + row.selections,
      engagementMs: (current?.engagementMs ?? 0) + row.engagementMs,
    });
  }
  return [...grouped.values()].sort((left, right) => right.selections - left.selections);
}

function UserMetrics({
  users, modules, tabs, daily, selectedUsers,
}: {
  users: ProductAnalyticsUser[];
  modules: ProductAnalyticsModule[];
  tabs: ProductAnalyticsTab[];
  daily: ProductAnalyticsDaily[];
  selectedUsers?: string[];
}) {
  const selected = selectedUsers ? new Set(selectedUsers) : null;
  const visibleUsers = selected ? users.filter((user) => selected.has(user.ssoId)) : users;
  const visibleModules = aggregateModules(selected ? modules.filter((row) => selected.has(row.ssoId)) : modules);
  const visibleTabs = aggregateTabs(selected ? tabs.filter((row) => selected.has(row.ssoId)) : tabs);
  const visibleDaily = daily.filter((row) => !selected || selected.has(row.ssoId));
  const usersBySsoId = new Map(users.map((user) => [user.ssoId, user]));
  const renderUser = (user: ProductAnalyticsUser) => (
    <Space size={8}>
      <Avatar size={32} src={user.avatar || undefined}>{user.name.trim().charAt(0).toUpperCase()}</Avatar>
      <div><Text strong>{user.name}</Text><br /><Text type="secondary">{user.email}</Text></div>
    </Space>
  );
  const userColumns: ColumnsType<ProductAnalyticsUser> = [
    { title: '用户', key: 'user', fixed: 'left', width: 220, render: (_, row) => renderUser(row) },
    { title: '活跃天', dataIndex: 'activeDays', align: 'right' },
    { title: '进入', dataIndex: 'sessions', align: 'right', sorter: (a, b) => a.sessions - b.sessions },
    { title: '停留', dataIndex: 'engagementMs', align: 'right', render: duration, sorter: (a, b) => a.engagementMs - b.engagementMs },
    { title: '模块进入', dataIndex: 'pageViews', align: 'right' },
    { title: 'Prompt', dataIndex: 'prompts', align: 'right', sorter: (a, b) => a.prompts - b.prompts },
    { title: '新建 Chat', dataIndex: 'chats', align: 'right' },
    { title: 'AI 完成率', dataIndex: 'completionRate', align: 'right', render: percent },
    { title: '右侧栏打开', dataIndex: 'rightPanelOpens', align: 'right' },
    { title: '最后活跃', dataIndex: 'lastSeenAt', width: 150, render: fmtLocalTime },
  ];
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Card size="small" title={selected ? '所选用户指标' : '用户指标明细'} extra={<Text type="secondary">停留仅统计页面可见时间</Text>}>
        <Table rowKey="ssoId" size="small" columns={userColumns} dataSource={visibleUsers} pagination={{ pageSize: 20, hideOnSinglePage: true }} scroll={{ x: 1100 }} />
      </Card>
      <Card size="small" title="每日用户指标">
        <Table rowKey={(row) => `${row.ssoId}:${row.date}`} size="small" dataSource={visibleDaily} pagination={{ pageSize: 20, hideOnSinglePage: true }} scroll={{ x: 900 }} columns={[
          { title: '日期', dataIndex: 'date', fixed: 'left', width: 110 },
          {
            title: '用户', dataIndex: 'ssoId', width: 220,
            render: (value: string) => {
              const user = usersBySsoId.get(value);
              return user ? renderUser(user) : value;
            },
          },
          { title: '进入', dataIndex: 'sessions', align: 'right' },
          { title: '可见停留', dataIndex: 'engagementMs', align: 'right', render: duration },
          { title: '模块进入', dataIndex: 'pageViews', align: 'right' },
          { title: 'Prompt', dataIndex: 'prompts', align: 'right' },
          { title: '新建 Chat', dataIndex: 'chats', align: 'right' },
          { title: 'AI 成功', dataIndex: 'completedTurns', align: 'right' },
          { title: 'AI 失败', dataIndex: 'failedTurns', align: 'right' },
          { title: '右侧栏打开', dataIndex: 'rightPanelOpens', align: 'right' },
        ]} />
      </Card>
      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          <Card size="small" title="模块进入与停留">
            <Table rowKey="pageName" size="small" pagination={false} dataSource={visibleModules} columns={[
              { title: '模块', dataIndex: 'pageName', render: (value: string) => PAGE_LABELS[value] ?? value },
              { title: '进入次数', dataIndex: 'entries', align: 'right' },
              { title: '可见停留', dataIndex: 'engagementMs', align: 'right', render: duration },
            ]} />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card size="small" title="任务右侧栏 Tab">
            <Table rowKey="tabName" size="small" pagination={false} dataSource={visibleTabs} locale={{ emptyText: '新埋点上线后开始采集' }} columns={[
              { title: 'Tab', dataIndex: 'tabName', render: (value: string) => TAB_LABELS[value] ?? value },
              { title: '点击次数', dataIndex: 'selections', align: 'right' },
              { title: '可见停留', dataIndex: 'engagementMs', align: 'right', render: duration },
            ]} />
          </Card>
        </Col>
      </Row>
    </Space>
  );
}

export function SuperAdminAnalytics() {
  const [filters, setFilters] = useState<BotAnalyticsFilters>({ days: 7 });
  const [report, setReport] = useState<BotAnalyticsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [selectedTeam, setSelectedTeam] = useState<number>();

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setReport(await superAdminApi.botAnalytics(filters));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => void load(), [load]);

  const columns = useMemo<ColumnsType<BotAnalyticsBreakdown>>(() => [
    { title: '卡片类型', dataIndex: 'cardType', render: (value: string) => CARD_LABELS[value] ?? value },
    { title: '发送', dataIndex: 'sent', align: 'right' },
    { title: '原始点击', dataIndex: 'clicked', align: 'right' },
    { title: '原始 CTR', dataIndex: 'rawCtr', align: 'right', render: percent },
    { title: '有效打开', dataIndex: 'landed', align: 'right' },
    { title: '有效 CTR', dataIndex: 'effectiveCtr', align: 'right', render: percent },
    { title: '卡片回答', dataIndex: 'answered', align: 'right' },
    { title: '曾提交失败', dataIndex: 'answerFailed', align: 'right' },
    { title: '回答率', dataIndex: 'answerRate', align: 'right', render: percent },
    { title: '平均打开耗时', dataIndex: 'averageLandingMs', align: 'right', render: duration },
  ], []);
  const team = report?.teams.find((item) => item.id === selectedTeam);
  const teamUserIds = team?.userIds ?? null;
  const effectiveUserIds = teamUserIds ?? (selectedUsers.length > 0 ? selectedUsers : null);
  const filteredUsers = effectiveUserIds
    ? report?.users.filter((user) => effectiveUserIds.includes(user.ssoId)) ?? []
    : [];
  const selectedMetrics = effectiveUserIds !== null ? {
    activeDays: filteredUsers.reduce((sum, user) => sum + user.activeDays, 0),
    pageViews: filteredUsers.reduce((sum, user) => sum + user.pageViews, 0),
    sessions: filteredUsers.reduce((sum, user) => sum + user.sessions, 0),
    engagementMs: filteredUsers.reduce((sum, user) => sum + user.engagementMs, 0),
    prompts: filteredUsers.reduce((sum, user) => sum + user.prompts, 0),
    completedTurns: filteredUsers.reduce((sum, user) => sum + user.completedTurns, 0),
    failedTurns: filteredUsers.reduce((sum, user) => sum + user.failedTurns, 0),
    rightPanelOpens: filteredUsers.reduce((sum, user) => sum + user.rightPanelOpens, 0),
  } : null;
  const selectedCompletionRate = selectedMetrics && selectedMetrics.completedTurns + selectedMetrics.failedTurns > 0
    ? selectedMetrics.completedTurns / (selectedMetrics.completedTurns + selectedMetrics.failedTurns)
    : null;

  const update = (patch: Partial<BotAnalyticsFilters>) => setFilters((current) => ({ ...current, ...patch }));
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
        <Space wrap>
          <Segmented
            value={filters.days}
            options={[7, 14, 30].map((value) => ({ label: `近 ${value} 天`, value }))}
            onChange={(value) => update({ days: value as BotAnalyticsDays })}
          />
          <Select
            allowClear
            placeholder="全部卡片类型"
            value={filters.cardType}
            style={{ width: 150 }}
            options={BOT_CARD_TYPES.map((value) => ({ label: CARD_LABELS[value], value }))}
            onChange={(value: BotAnalyticsCardType | undefined) => update({ cardType: value })}
          />
          <Select
            allowClear
            placeholder="全部 Provider"
            value={filters.provider}
            style={{ width: 150 }}
            options={BOT_PROVIDERS.map((value) => ({ label: PROVIDER_LABELS[value], value }))}
            onChange={(value: BotAnalyticsProvider | undefined) => update({ provider: value })}
          />
        </Space>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>刷新</Button>
      </Space>

      {error ? <Alert type="error" showIcon message="指标加载失败" description={error} /> : null}
      {!report && loading ? <Skeleton active paragraph={{ rows: 10 }} /> : null}
      {report ? (
        <>
          <Card size="small" title="产品核心指标" extra={<Space wrap>
            <Select
              allowClear showSearch optionFilterProp="label" placeholder="全部团队"
              value={selectedTeam} style={{ width: 180 }}
              options={report.teams.map((item) => ({ label: item.name, value: item.id }))}
              onChange={(value: number | undefined) => {
                setSelectedTeam(value);
                if (value !== undefined) setSelectedUsers([]);
              }}
            />
            <Select
              mode="multiple" allowClear showSearch optionFilterProp="label" placeholder="全部用户"
              disabled={selectedTeam !== undefined}
              value={teamUserIds ?? selectedUsers} maxTagCount="responsive" style={{ width: 320 }}
              options={report.users.map((user) => ({ label: `${user.name}${user.email ? ` · ${user.email}` : ''}`, value: user.ssoId }))}
              onChange={setSelectedUsers}
            />
          </Space>}>
            <Row gutter={[12, 12]}>
              <Col xs={12} md={6}><Statistic title={selectedMetrics ? '活跃人天' : '活跃用户'} value={selectedMetrics?.activeDays ?? report.product.activeUsers} /></Col>
              <Col xs={12} md={6}><Statistic title={selectedMetrics ? '模块进入次数' : '有效协作用户'} value={selectedMetrics?.pageViews ?? report.product.effectiveCollaborationUsers} /></Col>
              <Col xs={12} md={6}><Statistic title="成功 AI 轮次" value={selectedMetrics?.completedTurns ?? report.product.completedTurns} /></Col>
              <Col xs={12} md={6}><Statistic title="AI 完成率" value={percent(selectedMetrics ? selectedCompletionRate : report.product.completionRate)} /></Col>
            </Row>
            <Row gutter={[12, 12]} style={{ marginTop: space[3] }}>
              <Col xs={12} md={6}><Statistic title="平台进入次数" value={selectedMetrics?.sessions ?? report.product.sessions} /></Col>
              <Col xs={12} md={6}><Statistic title="可见停留时间" value={duration(selectedMetrics?.engagementMs ?? report.product.engagementMs)} /></Col>
              <Col xs={12} md={6}><Statistic title="Prompt 轮次" value={selectedMetrics?.prompts ?? report.product.prompts} /></Col>
              <Col xs={12} md={6}><Statistic title="右侧栏点击打开" value={selectedMetrics?.rightPanelOpens ?? report.product.rightPanelOpens} /></Col>
            </Row>
            {!selectedMetrics ? <Row gutter={[12, 12]} style={{ marginTop: space[3] }}>
              {report.product.funnel.map((step) => (
                <Col xs={24} md={Math.floor(24 / report.product.funnel.length)} key={step.eventName}>
                  <Text type="secondary">{({ page_viewed: '访问', devbox_bound: '绑定', task_created: '建任务', prompt_submitted: '发 Prompt', assistant_turn_completed: 'AI 完成' } as Record<string, string>)[step.eventName]}</Text>
                  <div><Text strong>{step.users}</Text> <Text type="secondary">({percent(step.conversion)})</Text></div>
                </Col>
              ))}
            </Row> : null}
          </Card>
          <UserMetrics users={report.users} modules={report.modules} tabs={report.tabs} daily={report.daily} selectedUsers={effectiveUserIds ?? undefined} />
          <Row gutter={[12, 12]}>
            <Col xs={24} sm={12} xl={6}><MetricCard title="飞书接受数" value={report.summary.sent} previous={report.previous.sent} tooltip="飞书消息接口成功接受的去重推送数，不代表真实曝光。" /></Col>
            <Col xs={24} sm={12} xl={6}><MetricCard title="原始点击数" value={report.summary.clicked} previous={report.previous.clicked} tooltip="至少访问过一次签名追踪链接的去重推送数。" /></Col>
            <Col xs={24} sm={12} xl={6}><MetricCard title="有效打开数" value={report.summary.landed} previous={report.previous.landed} tooltip="登录后成功解析并打开目标 task/chat 的去重推送数。" /></Col>
            <Col xs={24} sm={12} xl={6}><MetricCard title="有效点击率" value={report.summary.effectiveCtr} previous={report.previous.effectiveCtr} rate tooltip="有效打开数 ÷ 飞书接受数；无发送数据时显示为空。" /></Col>
          </Row>
          <Row gutter={[12, 12]}>
            <Col xs={24} sm={8}><MetricCard title="卡片回答成功" value={report.summary.answered} previous={report.previous.answered} tooltip="用户在待回答卡片中提交并被 Agent 接受的去重推送数。" /></Col>
            <Col xs={24} sm={8}><MetricCard title="卡片曾提交失败" value={report.summary.answerFailed} previous={report.previous.answerFailed} tooltip="至少发生过一次身份、参数、会话状态或 Agent 提交失败的去重推送数；重试后成功的卡片仍会计入。" /></Col>
            <Col xs={24} sm={8}><MetricCard title="卡片回答率" value={report.summary.answerRate} previous={report.previous.answerRate} rate tooltip="卡片输入提交成功数 ÷ 支持回复的 Bot 卡片发送数。" /></Col>
          </Row>

          <Card size="small" title="推送转化漏斗" extra={<Text type="secondary">原始 CTR {percent(report.summary.rawCtr)} · 有效 CTR {percent(report.summary.effectiveCtr)}</Text>}>
            <Funnel metrics={report.summary} />
          </Card>
          <Card size="small" title="每日趋势" extra={<Text type="secondary">按发送日期归属 · Asia/Shanghai</Text>}>
            <TrendChart rows={report.trend} />
          </Card>
          <Card size="small" title="卡片类型表现" extra={<Text type="secondary">平均有效打开耗时：{duration(report.summary.averageLandingMs)}</Text>}>
            <Table rowKey="cardType" size="small" columns={columns} dataSource={report.breakdown} pagination={false} scroll={{ x: 780 }} />
          </Card>
          <Card size="small" title="数据质量与口径">
            <Row gutter={[16, 16]}>
              <Col xs={12} md={6}><Statistic title="无发送记录点击" value={report.quality.orphanClicks} /></Col>
              <Col xs={12} md={6}><Statistic title="落地但无点击记录" value={report.quality.landedWithoutClick} /></Col>
              <Col xs={12} md={6}><Statistic title="重复点击次数" value={report.quality.repeatClicks} /></Col>
              <Col xs={12} md={6}><Statistic title="最后事件时间" value={report.quality.lastEventAt ? fmtLocalTime(report.quality.lastEventAt) : '—'} /></Col>
            </Row>
            <Space wrap style={{ marginTop: space[3] }}>
              <Tag>production</Tag>
              <Text type="secondary">发送 cohort：{new Date(report.range.from).toLocaleDateString()} 至今；重复点击不增加 CTR 分子。</Text>
            </Space>
          </Card>
        </>
      ) : null}
    </Space>
  );
}
