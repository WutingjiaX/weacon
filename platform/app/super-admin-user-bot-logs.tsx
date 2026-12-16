'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, DatePicker, Descriptions, Drawer, Input, Select, Skeleton, Space, Table, Tag, Timeline, Typography } from 'antd';
import type { ColumnsType, TablePaginationConfig } from 'antd/es/table';
import type { Dayjs } from 'dayjs';
import type { UserBotLogEvent, UserBotLogSummary } from '@/module/user-bot-gateway/logs';
import { superAdminApi } from './lib/superAdminApi';

const { Paragraph, Text } = Typography;
const { RangePicker } = DatePicker;

const resultColor: Record<string, string> = { success: 'success', failure: 'error', timeout: 'error', retry: 'warning', rejected: 'warning', ignored: 'default', started: 'processing' };

export function SuperAdminUserBotLogs() {
  const [items, setItems] = useState<UserBotLogSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [result, setResult] = useState<string>();
  const [chatType, setChatType] = useState<string>();
  const [keywordDraft, setKeywordDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [range, setRange] = useState<[Dayjs | null, Dayjs | null] | null>(null);
  const [selected, setSelected] = useState<UserBotLogSummary>();
  const [events, setEvents] = useState<UserBotLogEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);

  const load = useCallback(async () => {
    const current = ++sequence.current;
    setLoading(true); setError('');
    try {
      const response = await superAdminApi.userBotLogs({ page, pageSize, result, chatType, keyword: keyword || undefined,
        from: range?.[0]?.startOf('day').toISOString(), to: range?.[1]?.endOf('day').toISOString() });
      if (current === sequence.current) { setItems(response.items); setTotal(response.total); }
    } catch (loadError) { if (current === sequence.current) setError(loadError instanceof Error ? loadError.message : String(loadError)); }
    finally { if (current === sequence.current) setLoading(false); }
  }, [chatType, keyword, page, pageSize, range, result]);

  useEffect(() => void load(), [load]);

  const openDetail = async (row: UserBotLogSummary) => {
    setSelected(row); setEvents([]); setDetailLoading(true);
    try { setEvents(await superAdminApi.userBotLog(row.trace_id)); }
    catch (loadError) { setError(loadError instanceof Error ? loadError.message : String(loadError)); }
    finally { setDetailLoading(false); }
  };

  const columns: ColumnsType<UserBotLogSummary> = [
    { title: '最后时间', dataIndex: 'last_at', width: 180, render: (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false }) },
    { title: 'Bot / 所有者', width: 210, render: (_, row) => <Space direction="vertical" size={0}><Text code>{row.app_id}</Text><Text type="secondary">{row.owner_sso_id}</Text></Space> },
    { title: '场景', dataIndex: 'chat_type', width: 85, render: (value: string) => <Tag>{value === 'p2p' ? '私聊' : '群聊'}</Tag> },
    { title: '当前阶段', width: 190, render: (_, row) => <Space direction="vertical" size={0}><Text>{row.stage}</Text><Text type="secondary">{row.event_type}</Text></Space> },
    { title: '结果', dataIndex: 'result', width: 95, render: (value: string) => <Tag color={resultColor[value]}>{value}</Tag> },
    { title: '原因 / 错误', width: 260, ellipsis: true, render: (_, row) => row.reason_code || row.message || '—' },
    { title: 'Action / Task', width: 220, render: (_, row) => <Space direction="vertical" size={0}><Text code>{row.action_id || '—'}</Text><Text type="secondary">{row.target_task_id || '—'}</Text></Space> },
    { title: '事件', dataIndex: 'event_count', width: 70 },
    { title: '操作', fixed: 'right', width: 80, render: (_, row) => <Button type="link" onClick={() => void openDetail(row)}>详情</Button> },
  ];

  const changePage = (pagination: TablePaginationConfig) => { setPage(pagination.current ?? 1); setPageSize(pagination.pageSize ?? 20); };
  return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    <Paragraph type="secondary" style={{ margin: 0 }}>按一条飞书消息聚合展示从长连接接收、权限判断、Agent 执行到飞书回复的诊断时间线。日志保留 14 天。</Paragraph>
    <Space wrap>
      <Select allowClear placeholder="全部场景" value={chatType} style={{ width: 130 }} onChange={(value) => { setChatType(value); setPage(1); }} options={[{ value: 'p2p', label: '私聊' }, { value: 'group', label: '群聊' }]} />
      <Select allowClear placeholder="全部结果" value={result} style={{ width: 150 }} onChange={(value) => { setResult(value); setPage(1); }} options={['started', 'success', 'failure', 'retry', 'rejected', 'ignored', 'timeout'].map((value) => ({ value, label: value }))} />
      <RangePicker value={range} onChange={(value) => { setRange(value); setPage(1); }} />
      <Input.Search allowClear enterButton="筛选" style={{ width: 300 }} placeholder="Message / Action / Task / Chat / 错误" value={keywordDraft} onChange={(event) => setKeywordDraft(event.target.value)} onSearch={() => { setKeyword(keywordDraft.trim()); setPage(1); }} />
      <Button loading={loading} onClick={() => void load()}>刷新</Button>
    </Space>
    {error ? <Alert type="error" showIcon message="User Bot 日志加载失败" description={error} /> : null}
    <Table rowKey="trace_id" size="small" loading={loading} columns={columns} dataSource={items} scroll={{ x: 1450 }} onChange={changePage} pagination={{ current: page, pageSize, total, showSizeChanger: true, showTotal: (count) => `共 ${count} 条` }} />
    <Drawer width={820} title={selected ? `User Bot 时间线 · ${selected.feishu_message_id || selected.trace_id}` : 'User Bot 时间线'} open={Boolean(selected)} onClose={() => setSelected(undefined)}>
      {detailLoading ? <Skeleton active /> : null}
      {selected && !detailLoading ? <Space direction="vertical" size={18} style={{ width: '100%' }}>
        <Descriptions bordered size="small" column={2} items={[
          { key: 'bot', label: 'Bot', children: selected.app_id }, { key: 'owner', label: '所有者', children: selected.owner_sso_id },
          { key: 'message', label: '飞书 Message ID', span: 2, children: <Text code>{selected.feishu_message_id || '—'}</Text> },
          { key: 'action', label: 'Action ID', span: 2, children: <Text code>{selected.action_id || '—'}</Text> },
        ]} />
        <Timeline items={events.map((event) => ({ color: resultColor[event.result], children: <Space direction="vertical" size={2}>
          <Space><Text>{new Date(event.occurred_at).toLocaleString('zh-CN', { hour12: false })}</Text><Tag>{event.stage}</Tag><Tag color={resultColor[event.result]}>{event.result}</Tag></Space>
          <Text strong>{event.event_type}</Text>{event.reason_code || event.message || event.error_message ? <Text type="secondary">{event.reason_code || event.message || event.error_message}</Text> : null}
          {event.details_json ? <pre style={{ maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', margin: 0 }}>{event.details_json}</pre> : null}
        </Space> }))} />
      </Space> : null}
    </Drawer>
  </Space>;
}
