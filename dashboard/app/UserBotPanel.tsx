'use client';

import { Alert, Button, Card, Col, Flex, Input, Progress, Row, Segmented, Select, Space, Statistic, Table, Tag, Typography } from 'antd';
import type { TableColumnsType } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DashboardReport, UserBotRecord } from '@/module/analytics';

const { Text, Title } = Typography;
type BotMessage = UserBotRecord;
const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
const number = (value: number) => new Intl.NumberFormat('zh-CN').format(value);
const percent = (value: number | null) => value == null ? '—' : `${(value * 100).toFixed(1)}%`;
const localTime = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(value));
const latency = (ms: number | null) => ms == null ? '—' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} 秒`;
const STATUS_NAMES: Record<string, string> = { ignored: '已忽略', rejected_sender: '发送人被拒绝', provisioning: '准备群环境', queued: '待处理', processing: '处理中', dispatching: '下发中', queued_chat: '对话排队', running: '执行中', succeeded: '成功', failed: '失败' };
const REASON_NAMES: Record<string, string> = { accepted: '正常接收', historical_unknown: '历史数据（入口未知）', unsupported_message: '不支持的消息类型', empty_prompt: '空消息', group_not_mentioned: '群聊未 @ Bot', sender_not_allowed: '发送人无权限', sender_unresolved: '发送人身份解析失败', private_target_missing: '私聊目标未配置', group_target_not_ready: '群环境未就绪' };

export function UserBotPanel({ report }: { report: DashboardReport }) {
	const [scene, setScene] = useState<'all' | 'p2p' | 'group'>('all');
	const [status, setStatus] = useState('');
	const [query, setQuery] = useState('');
	const [rows, setRows] = useState<BotMessage[]>([]);
	const [nextCursor, setNextCursor] = useState<number | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState('');
	const requestVersion = useRef(0);
	const load = useCallback(async (cursor?: number, signal?: AbortSignal) => {
		const version = ++requestVersion.current;
		setLoading(true); setError('');
		try {
			const params = new URLSearchParams({ days: String(report.days), scene, status, query });
			if (report.selectedDate) params.set('date', report.selectedDate);
			if (cursor) params.set('beforeId', String(cursor));
			const response = await fetch(`${BASE}/api/user-bot-records?${params}`, { cache: 'no-store', signal });
			if (response.status === 401) { window.location.assign(`${BASE}/login`); return; }
			const body = await response.json() as { ok: boolean; records?: BotMessage[]; nextCursor?: number | null; error?: string };
			if (!response.ok || !body.records) throw new Error(body.error || 'User Bot 记录读取失败');
			if (version !== requestVersion.current) return;
			setRows((current) => cursor ? [...current, ...body.records!] : body.records!);
			setNextCursor(body.nextCursor ?? null);
		} catch (cause) {
			if (cause instanceof DOMException && cause.name === 'AbortError') return;
			if (version === requestVersion.current) setError(cause instanceof Error ? cause.message : 'User Bot 记录读取失败');
		} finally { if (!signal?.aborted && version === requestVersion.current) setLoading(false); }
	}, [query, report.days, report.selectedDate, scene, status]);
	useEffect(() => {
		requestVersion.current += 1;
		setRows([]); setNextCursor(null);
		const controller = new AbortController();
		const timer = window.setTimeout(() => void load(undefined, controller.signal), 250);
		return () => { window.clearTimeout(timer); controller.abort(); };
	}, [load]);
	const columns: TableColumnsType<BotMessage> = [
		{ title: '时间', dataIndex: 'createdAt', width: 150, sorter: (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt), render: localTime },
		{ title: 'Bot 所有者', dataIndex: 'ownerName', width: 170, render: (_, row) => <div className="user-name"><Text strong>{row.ownerName}</Text><Text type="secondary">{row.ownerSsoId}</Text></div> },
		{ title: '场景', width: 100, render: (_, row) => row.chatType === 'p2p' ? <Tag color="blue">私聊</Tag> : row.chatType === 'group' && row.mentionedBot ? <Tag color="purple">群聊 @</Tag> : <Tag>群聊未 @</Tag> },
		{ title: '发送人', dataIndex: 'senderSsoId', width: 145, render: (value: string) => value || '未识别' },
		{ title: '入口结果', dataIndex: 'ingressResult', width: 145, render: (value: string, row) => <Space direction="vertical" size={0}><Tag color={value === 'accepted' ? 'success' : value === 'failed' ? 'error' : 'default'}>{value}</Tag>{row.ingressReason && <Text type="secondary">{REASON_NAMES[row.ingressReason] ?? row.ingressReason}</Text>}</Space> },
		{ title: '当前状态', dataIndex: 'status', width: 120, render: (value: string) => STATUS_NAMES[value] ?? value },
		{ title: '目标 Task / Chat', width: 190, render: (_, row) => row.targetTaskId ? <div className="user-name"><Text>{row.targetTaskId}</Text><Text type="secondary">{row.targetChatId}</Text></div> : '—' },
		{ title: '耗时', width: 90, render: (_, row) => row.completedAt ? latency(Date.parse(row.completedAt) - Date.parse(row.createdAt)) : '—' },
		{ title: '错误', dataIndex: 'error', ellipsis: true, width: 220, render: (value: string) => value || '—' },
	];
	const terminal = report.userBot.succeeded + report.userBot.failed;
	return <Card className="panel users-panel">
		<Flex className="panel-title" justify="space-between" align="start" gap={16} wrap><div><Title level={4}>User Bot 对话记录</Title><Text type="secondary">私聊、群聊 @、入口判定与执行结果；服务端筛选，每页 50 条</Text></div><Space wrap><Segmented value={scene} onChange={(value) => setScene(value as typeof scene)} options={[{ label: '全部', value: 'all' }, { label: '私聊', value: 'p2p' }, { label: '群聊 @', value: 'group' }]} /><Select value={status} onChange={setStatus} style={{ width: 140 }} options={[{ label: '全部状态', value: '' }, ...report.userBot.statuses.map((row) => ({ label: STATUS_NAMES[row.status] ?? row.status, value: row.status }))]} /><Input.Search allowClear placeholder="搜索用户、Task、Chat 或错误" value={query} onChange={(event) => setQuery(event.target.value)} style={{ width: 280 }} /></Space></Flex>
		<Row gutter={[12, 12]}>
			<Col xs={12} md={8} xl={4}><Card size="small"><Statistic title="私聊消息" value={number(report.userBot.privateMessages)} /></Card></Col>
			<Col xs={12} md={8} xl={4}><Card size="small"><Statistic title="群聊 @" value={number(report.userBot.groupMentions)} /></Card></Col>
			<Col xs={12} md={8} xl={4}><Card size="small"><Statistic title="成功率" value={percent(report.userBot.successRate)} suffix={terminal ? `${terminal} 条终态` : undefined} /></Card></Col>
			<Col xs={12} md={8} xl={4}><Card size="small"><Statistic title="平均处理耗时" value={latency(report.userBot.averageLatencyMs)} /></Card></Col>
			<Col xs={12} md={8} xl={4}><Card size="small"><Statistic title="活跃 Bot" value={number(report.userBot.activeBots)} /></Card></Col>
			<Col xs={12} md={8} xl={4}><Card size="small"><Statistic title="已识别发送人" value={number(report.userBot.activeSenders)} /></Card></Col>
		</Row>
		<Row gutter={[14, 14]} className="user-bot-breakdown">
			<Col xs={24} xl={12}><Card size="small" title="当前状态分布"><Space direction="vertical" className="full-width">{report.userBot.statuses.map((row) => <div key={row.status}><Flex justify="space-between"><Text>{STATUS_NAMES[row.status] ?? row.status}</Text><Text>{number(row.messages)}</Text></Flex><Progress showInfo={false} percent={report.userBot.received ? Math.round(row.messages / report.userBot.received * 100) : 0} /></div>)}</Space></Card></Col>
			<Col xs={24} xl={12}><Card size="small" title="入口判定原因"><Space direction="vertical" className="full-width">{report.userBot.reasons.slice(0, 8).map((row) => <Flex key={row.reason} justify="space-between"><Text>{REASON_NAMES[row.reason] ?? row.reason}</Text><Text>{number(row.messages)}</Text></Flex>)}</Space></Card></Col>
		</Row>
		{error && <Alert type="error" showIcon message={error} action={<Button size="small" danger onClick={() => void load()}>重试</Button>} />}
		<Table rowKey="id" columns={columns} dataSource={rows} loading={loading && rows.length === 0} pagination={false} scroll={{ x: 1430 }} size="small" />
		{nextCursor && <Flex justify="center" className="user-bot-load-more"><Button loading={loading} onClick={() => void load(nextCursor)}>加载更多</Button></Flex>}
	</Card>;
}
