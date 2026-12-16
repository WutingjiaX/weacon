'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, DatePicker, Descriptions, Drawer, Input, Select, Skeleton, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType, TablePaginationConfig } from 'antd/es/table';
import type { Dayjs } from 'dayjs';
import type { WebhookLog, WebhookLogSummary } from '@/module/webhooks/logs';
import { superAdminApi } from './lib/superAdminApi';
import { WebhookFeishuGroups } from './components/WebhookFeishuGroups';

const { Paragraph, Text } = Typography;
const { RangePicker } = DatePicker;

function JsonBlock({ value, empty = '—' }: { value: string | null; empty?: string }) {
  if (!value) return <Text type="secondary">{empty}</Text>;
  let display = value;
  try { display = JSON.stringify(JSON.parse(value), null, 2); } catch { /* Keep raw input. */ }
  return <pre style={{ margin: 0, padding: 12, maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: 'var(--bx-bg-subtle)', borderRadius: 'var(--bx-radius-sm)' }}>{display}</pre>;
}

export function SuperAdminWebhookLogs() {
  const [items, setItems] = useState<WebhookLogSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [webhookName, setWebhookName] = useState<string>();
  const [outcome, setOutcome] = useState<string>();
  const [keywordDraft, setKeywordDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [rangeDraft, setRangeDraft] = useState<[Dayjs | null, Dayjs | null] | null>(null);
  const [range, setRange] = useState<[Dayjs | null, Dayjs | null] | null>(null);
  const [selectedId, setSelectedId] = useState<number>();
  const [detail, setDetail] = useState<WebhookLog>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requestSequence = useRef(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const sequence = ++requestSequence.current;
    try {
      const result = await superAdminApi.webhookLogs({
        page,
        pageSize,
        webhookName,
        outcome,
        keyword: keyword || undefined,
        from: range?.[0]?.startOf('day').toISOString(),
        to: range?.[1]?.endOf('day').toISOString(),
      });
      if (sequence !== requestSequence.current) return;
      setItems(result.items);
      setTotal(result.total);
    } catch (loadError) {
      if (sequence === requestSequence.current) setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, [keyword, outcome, page, pageSize, range, webhookName]);

  useEffect(() => void load(), [load]);

  const openDetail = async (id: number) => {
    setSelectedId(id);
    setDetail(undefined);
    setDetailLoading(true);
    try {
      setDetail(await superAdminApi.webhookLog(id));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setDetailLoading(false);
    }
  };

  const applyFilters = () => {
    setKeyword(keywordDraft.trim());
    setRange(rangeDraft);
    setPage(1);
  };

  const resetFilters = () => {
    setWebhookName(undefined);
    setOutcome(undefined);
    setKeywordDraft('');
    setKeyword('');
    setRangeDraft(null);
    setRange(null);
    setPage(1);
  };

  const columns: ColumnsType<WebhookLogSummary> = [
    { title: '调用时间', dataIndex: 'created_at', width: 190, render: (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false }) },
    { title: 'Webhook', dataIndex: 'webhook_name', width: 170, render: (value: string) => <Tag>{value}</Tag> },
    { title: '请求', dataIndex: 'request_url', ellipsis: true, render: (value: string, row) => <Space><Text code>{row.request_method}</Text><Text>{value}</Text></Space> },
    { title: '状态码', dataIndex: 'response_status', width: 100, render: (value: number) => <Tag color={value < 400 ? 'success' : 'error'}>{value}</Tag> },
    { title: '耗时', dataIndex: 'duration_ms', width: 100, render: (value: number) => `${value} ms` },
    { title: '错误', dataIndex: 'error_message', width: 220, ellipsis: true, render: (value: string | null) => value || '—' },
    { title: '操作', key: 'action', width: 90, fixed: 'right', render: (_, row) => <Button type="link" onClick={() => void openDetail(row.id)}>详情</Button> },
  ];

  const changePage = (pagination: TablePaginationConfig) => {
    setPage(pagination.current ?? 1);
    setPageSize(pagination.pageSize ?? 20);
  };

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Paragraph type="secondary" style={{ margin: 0 }}>记录所有公开 Webhook 的请求、响应、耗时和错误。鉴权凭证、Cookie、Token 与签名字段会自动脱敏。</Paragraph>
      <Space wrap>
        <Select allowClear placeholder="全部 Webhook" style={{ width: 200 }} value={webhookName} onChange={(value) => { setWebhookName(value); setPage(1); }} options={[
          { value: 'bot-notify', label: 'bot-notify' },
          { value: 'resume-chat', label: 'resume-chat' },
          { value: 'meego-webhook', label: 'meego-webhook' },
        ]} />
        <Select allowClear placeholder="全部结果" style={{ width: 140 }} value={outcome} onChange={(value) => { setOutcome(value); setPage(1); }} options={[
          { value: 'success', label: '成功（< 400）' },
          { value: 'error', label: '错误（≥ 400）' },
        ]} />
        <RangePicker value={rangeDraft} onChange={(value) => setRangeDraft(value)} allowClear />
        <Input.Search allowClear placeholder="搜索 URL 或错误信息" style={{ width: 260 }} value={keywordDraft} onChange={(event) => setKeywordDraft(event.target.value)} onSearch={applyFilters} enterButton="筛选" loading={loading} />
        <Button onClick={resetFilters}>重置</Button>
        <Button onClick={() => void load()} loading={loading}>刷新</Button>
      </Space>
      {error ? <Alert type="error" showIcon message="Webhook 日志加载失败" description={error} /> : null}
      <Table rowKey="id" size="small" loading={loading} columns={columns} dataSource={items} scroll={{ x: 1100 }} onChange={changePage} pagination={{ current: page, pageSize, total, showSizeChanger: true, showTotal: (count) => `共 ${count} 条` }} />
      <Drawer title={detail ? `${detail.webhook_name} · #${detail.id}` : 'Webhook 日志详情'} width={760} open={selectedId !== undefined} onClose={() => { setSelectedId(undefined); setDetail(undefined); }}>
        {detailLoading ? <Skeleton active /> : null}
        {detail ? <Space direction="vertical" size={18} style={{ width: '100%' }}>
          <Descriptions bordered size="small" column={2} items={[
            { key: 'time', label: '调用时间', children: new Date(detail.created_at).toLocaleString('zh-CN', { hour12: false }) },
            { key: 'duration', label: '耗时', children: `${detail.duration_ms} ms` },
            { key: 'request', label: '请求', span: 2, children: <Text code>{detail.request_method} {detail.request_url}</Text> },
            { key: 'status', label: '状态码', children: <Tag color={detail.response_status < 400 ? 'success' : 'error'}>{detail.response_status}</Tag> },
            { key: 'error', label: '错误', children: detail.error_message || '—' },
          ]} />
          <WebhookFeishuGroups query={detail.request_query} request={detail.request_body} response={detail.response_body} />
          <section><Paragraph strong>URL Query</Paragraph><JsonBlock value={detail.request_query} /></section>
          <section><Paragraph strong>请求 Headers</Paragraph><JsonBlock value={detail.request_headers} /></section>
          <section><Paragraph strong>请求 Body / 输入参数</Paragraph><JsonBlock value={detail.request_body} /></section>
          <section><Paragraph strong>响应 Body / 输出参数</Paragraph><JsonBlock value={detail.response_body} /></section>
          {detail.error_stack ? <section><Paragraph strong>错误日志</Paragraph><JsonBlock value={detail.error_stack} /></section> : null}
        </Space> : null}
      </Drawer>
    </Space>
  );
}
