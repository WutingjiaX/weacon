'use client';

import {
	Alert,
	Avatar,
	Button,
	Card,
	Col,
	DatePicker,
	Flex,
	Layout,
	Progress,
	Row,
	Segmented,
	Space,
	Spin,
	Statistic,
	Switch,
	Table,
	Tag,
	Typography,
} from 'antd';
import type { TableColumnsType } from 'antd';
import dayjs from 'dayjs';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DashboardReport, ReportDays } from '@/module/analytics';
import { UserTrendCharts } from './UserTrendCharts';
import { UserBotPanel } from './UserBotPanel';

const { Content, Header } = Layout;
const { Paragraph, Text, Title } = Typography;
const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
const PAGE_NAMES: Record<string, string> = {
	devbox: '开发机', tasks: '任务', 'scheduled-tasks': '定时任务', requirements: '需求空间',
	teams: '人员管理', scripts: '脚本管理', repositories: '脚本配置', settings: '个人设置',
	'super-admin': '超级管理员',
};
const EVENT_NAMES: Record<string, string> = {
	app_session_started: '访问会话', page_viewed: '页面访问', prompt_submitted: 'Prompt 提交',
	assistant_turn_completed: 'AI 完成', assistant_turn_failed: 'AI 失败', task_created: '任务创建',
	chat_created: 'Chat 创建', devbox_bound: '开发机绑定', engagement_interval_recorded: '停留区间',
};
const AGENT_NAMES: Record<string, string> = {
	'claude-code': 'Claude Code', codex: 'Codex', traex: 'TraeX', pi: 'Pi', unknown: '未知',
};

const number = (value: number) => new Intl.NumberFormat('zh-CN').format(value);
const percent = (value: number | null) => value == null ? '—' : `${(value * 100).toFixed(1)}%`;
function duration(ms: number) {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `${minutes} 分钟`;
	return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}
function localTime(value: string) {
	return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}
function shanghaiDate(dayOffset: number) {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() - dayOffset * 86_400_000));
}

function SparkChart({ rows }: { rows: DashboardReport['daily'] }) {
	const max = Math.max(...rows.map((row) => row.activeUsers), 1);
	const points = rows.map((row, index) => `${18 + index * (664 / Math.max(rows.length - 1, 1))},${172 - row.activeUsers / max * 130}`).join(' ');
	return <div className="chart-wrap"><svg viewBox="0 0 700 210" role="img" aria-label="每日活跃用户趋势">
		{[42, 85, 128, 172].map((y) => <line key={y} x1="18" x2="682" y1={y} y2={y} className="grid-line" />)}
		<polyline points={points} className="area-line" />
		{rows.map((row, index) => <g key={row.date}>
			<circle cx={18 + index * (664 / Math.max(rows.length - 1, 1))} cy={172 - row.activeUsers / max * 130} r="4"><title>{`${row.date}：${row.activeUsers} 活跃用户`}</title></circle>
			{(rows.length <= 14 || index % 3 === 0) && <text x={18 + index * (664 / Math.max(rows.length - 1, 1))} y="198" textAnchor="middle">{row.date.slice(5)}</text>}
		</g>)}
	</svg></div>;
}

function Metric({ label, value, note, tone }: { label: string; value: string; note: string; tone: string }) {
	return <Card className={`metric-card ${tone}`}><Statistic title={label} value={value} /><Text type="secondary">{note}</Text></Card>;
}

function PanelTitle({ title, description, extra }: { title: string; description: string; extra?: React.ReactNode }) {
	return <Flex className="panel-title" justify="space-between" align="start" gap={16}>
		<div><Title level={4}>{title}</Title><Text type="secondary">{description}</Text></div>
		{extra && <Text type="secondary">{extra}</Text>}
	</Flex>;
}

export default function DashboardPage() {
	const [days, setDays] = useState<ReportDays>(7);
	const [selectedDate, setSelectedDate] = useState('');
	const [report, setReport] = useState<DashboardReport | null>(null);
	const [error, setError] = useState('');
	const [loading, setLoading] = useState(true);
	const [agentMetric, setAgentMetric] = useState<'prompts' | 'chats'>('prompts');
	const [aggregateByAgent, setAggregateByAgent] = useState(false);
	const load = useCallback(async () => {
		setLoading(true); setError('');
		try {
			const query = selectedDate ? `date=${encodeURIComponent(selectedDate)}` : `days=${days}`;
			const response = await fetch(`${BASE}/api/report?${query}`, { cache: 'no-store' });
			if (response.status === 401) { window.location.assign(`${BASE}/login`); return; }
			const body = await response.json() as { ok: boolean; report?: DashboardReport; error?: string };
			if (!response.ok || !body.report) throw new Error(body.error || '指标读取失败');
			setReport(body.report);
		} catch (cause) { setError(cause instanceof Error ? cause.message : '指标读取失败'); }
		finally { setLoading(false); }
	}, [days, selectedDate]);
	useEffect(() => void load(), [load]);
	const logout = async () => { await fetch(`${BASE}/api/auth/logout`, { method: 'POST' }); window.location.assign(`${BASE}/login`); };
	const maxEvent = useMemo(() => Math.max(...(report?.events.map((row) => row.events) ?? [1]), 1), [report]);
	const setRecentDays = (value: ReportDays) => { setSelectedDate(''); setDays(value); };
	const selectQuickDate = (offset: number) => setSelectedDate(shanghaiDate(offset));

	type User = DashboardReport['users'][number];
	type Module = DashboardReport['modules'][number];
	type AgentUser = DashboardReport['agentUsers'][number];
	type AgentAggregate = { provider: string; users: number; prompts: number; chats: number };
	const agentAggregates = useMemo<AgentAggregate[]>(() => {
		const aggregates = new Map<string, AgentAggregate & { ssoIds: Set<string> }>();
		for (const row of report?.agentUsers ?? []) {
			const aggregate = aggregates.get(row.provider) ?? { provider: row.provider, users: 0, prompts: 0, chats: 0, ssoIds: new Set<string>() };
			aggregate.ssoIds.add(row.ssoId);
			aggregate.users = aggregate.ssoIds.size;
			aggregate.prompts += row.prompts;
			aggregate.chats += row.chats;
			aggregates.set(row.provider, aggregate);
		}
		return [...aggregates.values()].map(({ ssoIds: _, ...aggregate }) => aggregate);
	}, [report]);
	const completionRate = (user: User) => {
		const total = user.completed + user.failed;
		return total ? user.completed / total : -1;
	};
	const userColumns: TableColumnsType<User> = [
		{ title: '用户', dataIndex: 'name', width: 250, render: (_, user) => <Space><Avatar src={user.avatar || undefined}>{user.name.trim().charAt(0).toUpperCase()}</Avatar><div className="user-name"><Text strong>{user.name}</Text><Text type="secondary">{user.email || user.ssoId}</Text></div></Space> },
		{ title: '活跃天', dataIndex: 'activeDays', align: 'right', sorter: (a, b) => a.activeDays - b.activeDays },
		{ title: '会话', dataIndex: 'sessions', align: 'right', sorter: (a, b) => a.sessions - b.sessions },
		{ title: 'Prompt', dataIndex: 'prompts', align: 'right', sorter: (a, b) => a.prompts - b.prompts },
		{ title: 'AI 完成率', align: 'right', sorter: (a, b) => completionRate(a) - completionRate(b), render: (_, user) => percent(completionRate(user) < 0 ? null : completionRate(user)) },
		{ title: '有效时长', dataIndex: 'engagementMs', align: 'right', sorter: (a, b) => a.engagementMs - b.engagementMs, render: duration },
		{ title: '最后事件', dataIndex: 'lastSeenAt', align: 'right', sorter: (a, b) => Date.parse(a.lastSeenAt) - Date.parse(b.lastSeenAt), render: localTime },
	];
	const moduleColumns: TableColumnsType<Module> = [
		{ title: '模块', dataIndex: 'name', render: (name: string) => <Text strong>{PAGE_NAMES[name] ?? name}</Text> },
		{ title: '用户', dataIndex: 'users', align: 'right' },
		{ title: '进入', dataIndex: 'entries', align: 'right' },
		{ title: '停留', dataIndex: 'engagementMs', align: 'right', render: duration },
	];
	const agentUserColumns: TableColumnsType<AgentUser> = [
		{ title: 'AI Agent', dataIndex: 'provider', width: 150, render: (provider: string) => <Tag color="purple">{AGENT_NAMES[provider] ?? provider}</Tag> },
		{ title: '用户', dataIndex: 'name', render: (_, user) => <div className="user-name"><Text strong>{user.name}</Text><Text type="secondary">{user.email || user.ssoId}</Text></div> },
		{ title: 'Prompt', dataIndex: 'prompts', align: 'right', sorter: (a, b) => a.prompts - b.prompts, defaultSortOrder: agentMetric === 'prompts' ? 'descend' : undefined },
		{ title: 'Chat', dataIndex: 'chats', align: 'right', sorter: (a, b) => a.chats - b.chats, defaultSortOrder: agentMetric === 'chats' ? 'descend' : undefined },
	];
	const agentAggregateColumns: TableColumnsType<AgentAggregate> = [
		{ title: 'AI Agent', dataIndex: 'provider', render: (provider: string) => <Tag color="purple">{AGENT_NAMES[provider] ?? provider}</Tag> },
		{ title: '用户', dataIndex: 'users', align: 'right', sorter: (a, b) => a.users - b.users },
		{ title: 'Prompt', dataIndex: 'prompts', align: 'right', sorter: (a, b) => a.prompts - b.prompts, defaultSortOrder: agentMetric === 'prompts' ? 'descend' : undefined },
		{ title: 'Chat', dataIndex: 'chats', align: 'right', sorter: (a, b) => a.chats - b.chats, defaultSortOrder: agentMetric === 'chats' ? 'descend' : undefined },
	];

	return <Layout className="dashboard-shell">
		<Header className="topbar">
			<Flex className="brand" align="center" gap={11}><Avatar shape="square" className="brand-mark">W</Avatar><div><Text strong>Weacon Metrics</Text><Text type="secondary">Platform Observatory</Text></div></Flex>
			<Space size="large"><Tag color="success">只读数据源</Tag><Button type="text" onClick={() => void logout()}>退出登录</Button></Space>
		</Header>
		<Content className="content">
			<Flex className="hero" justify="space-between" align="center" gap={24} wrap>
				<div><Text className="eyebrow">PLATFORM HEALTH</Text><Title level={1}>Weacon 平台指标</Title><Paragraph type="secondary">洞察产品使用、AI 协作与消息触达表现</Paragraph></div>
				<Space className="controls" wrap>
					<Segmented options={[7, 14, 30].map((value) => ({ label: `${value} 天`, value }))} value={selectedDate ? undefined : days} onChange={(value) => setRecentDays(value as ReportDays)} />
					<Space.Compact><Button onClick={() => selectQuickDate(0)}>今天</Button><Button onClick={() => selectQuickDate(1)}>昨天</Button><Button type={!selectedDate && days === 3 ? 'primary' : 'default'} onClick={() => setRecentDays(3)}>前三天</Button></Space.Compact>
					<DatePicker allowClear placeholder="指定日期" value={selectedDate ? dayjs(selectedDate) : null} onChange={(value) => setSelectedDate(value?.format('YYYY-MM-DD') ?? '')} />
					<Button type="primary" loading={loading} onClick={() => void load()}>刷新数据</Button>
				</Space>
			</Flex>
			{error && <Alert type="error" showIcon message={error} action={<Button size="small" danger onClick={() => void load()}>重试</Button>} />}
			{!report && loading ? <Card className="loading"><Spin tip="正在从只读 RDS 汇总指标…" size="large"><div className="loading-space" /></Spin></Card> : report && <>
				<Row gutter={[14, 14]} className="metric-grid">
					<Col xs={24} sm={12} xl={6}><Metric label="活跃用户" value={number(report.summary.activeUsers)} note={selectedDate ? `${selectedDate} 去重用户` : `近 ${days} 天去重用户`} tone="violet" /></Col>
					<Col xs={24} sm={12} xl={6}><Metric label="Prompt 提交" value={number(report.summary.prompts)} note={`${number(report.summary.sessions)} 次访问会话`} tone="blue" /></Col>
					<Col xs={24} sm={12} xl={6}><Metric label="AI 完成率" value={percent(report.summary.completionRate)} note={`${number(report.summary.completed)} 成功 · ${number(report.summary.failed)} 失败`} tone="green" /></Col>
					<Col xs={24} sm={12} xl={6}><Metric label="有效使用时长" value={duration(report.summary.engagementMs)} note="仅统计页面可见时间" tone="orange" /></Col>
				</Row>
				<Card className="panel users-panel"><PanelTitle title="用户活跃明细" description="每日趋势与汇总明细，按有效使用时长与 Prompt 排序" extra={`更新于 ${localTime(report.generatedAt)}`} /><UserTrendCharts report={report} /><Table rowKey="ssoId" columns={userColumns} dataSource={report.users} pagination={false} scroll={{ x: 980 }} size="small" /></Card>
				<Card className="panel users-panel"><PanelTitle title="AI Agent 分类统计" description={aggregateByAgent ? '按 AI Agent 聚合 Prompt / Chat 与去重用户数' : '按 AI Agent 与用户统计 Prompt / Chat 数量'} extra={<Space wrap><Space size="small"><Text type="secondary">按 Agent 聚合</Text><Switch size="small" checked={aggregateByAgent} onChange={setAggregateByAgent} /></Space><Segmented size="small" value={agentMetric} onChange={(value) => setAgentMetric(value as 'prompts' | 'chats')} options={[{ label: '按 Prompt', value: 'prompts' }, { label: '按 Chat', value: 'chats' }]} /></Space>} />{aggregateByAgent ? <Table key={`agent:${agentMetric}`} rowKey="provider" columns={agentAggregateColumns} dataSource={[...agentAggregates].sort((a, b) => b[agentMetric] - a[agentMetric])} pagination={false} scroll={{ x: 520 }} size="small" /> : <Table key={`user:${agentMetric}`} rowKey={(row) => `${row.provider}:${row.ssoId}`} columns={agentUserColumns} dataSource={[...report.agentUsers].sort((a, b) => b[agentMetric] - a[agentMetric])} pagination={false} scroll={{ x: 680 }} size="small" />}</Card>
				<UserBotPanel report={report} />
				<Row gutter={[14, 14]} className="panel-row">
					<Col xs={24} xl={14}><Card className="panel"><PanelTitle title="活跃趋势" description="每日去重活跃用户" extra={`${report.from.slice(0, 10)} — ${report.to.slice(0, 10)}`} /><SparkChart rows={report.daily} /></Card></Col>
					<Col xs={24} xl={10}><Card className="panel"><PanelTitle title="Bot 消息触达" description="飞书卡片完整转化链路" /><Space direction="vertical" size="middle" className="full-width">{[
						['发送', report.bot.sent, 1], ['点击', report.bot.clicked, report.bot.ctr], ['有效打开', report.bot.landed, report.bot.effectiveCtr],
						].map(([label, value, rate]) => <div key={String(label)}><Flex justify="space-between"><Text>{label}</Text><Text strong>{number(value as number)}</Text></Flex><Progress percent={Math.round(Number(rate ?? 0) * 100)} showInfo={false} /></div>)}</Space>
						<Row gutter={10} className="bot-rates"><Col span={12}><Card size="small"><Statistic title="原始 CTR" value={percent(report.bot.ctr)} /></Card></Col><Col span={12}><Card size="small"><Statistic title="有效 CTR" value={percent(report.bot.effectiveCtr)} /></Card></Col></Row>
					</Card></Col>
				</Row>
				<Row gutter={[14, 14]} className="panel-row">
					<Col xs={24} xl={12}><Card className="panel"><PanelTitle title="模块使用" description="进入次数与可见停留" /><Table rowKey="name" columns={moduleColumns} dataSource={report.modules.slice(0, 10)} pagination={false} size="small" /></Card></Col>
					<Col xs={24} xl={12}><Card className="panel"><PanelTitle title="事件分布" description="平台埋点事件量 Top 10" /><Space direction="vertical" size="middle" className="full-width">{report.events.slice(0, 10).map((row) => <div key={row.name}><Flex justify="space-between"><Text strong>{EVENT_NAMES[row.name] ?? row.name}</Text><Text type="secondary">{number(row.events)}</Text></Flex><Progress percent={Math.round(row.events / maxEvent * 100)} showInfo={false} strokeColor={{ from: '#9d86ff', to: '#5ba7ff' }} /></div>)}</Space></Card></Col>
				</Row>
			</>}
		</Content>
	</Layout>;
}
