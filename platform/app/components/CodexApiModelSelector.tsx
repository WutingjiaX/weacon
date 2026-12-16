'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Alert, App, Button, Input, Modal, Popover, Select, Space, Tabs, Typography } from 'antd';
import { withBase } from '../lib/basePath';
import { CodexModelEffortSelector, type CodexModelSelectorProps } from '../tasks-codex-model-effort-selector';
import { codexDisplaySelection, type CodexComposerModel } from '../tasks-codex-model-options';
import { ChatComposerSelectorButton } from './ChatComposerSelectorButton';

type Model = CodexComposerModel & { images?: boolean; providerId?: string; upstreamModelId?: string };
interface Props extends CodexModelSelectorProps { onChatCreated?: (chatId: string) => void }

/** Human-readable message excerpts only; never transfer encrypted provider state. */
function historySummary(events: Array<{ payload?: Record<string, unknown> }>): string {
  const messages: string[] = [];
  for (const row of events) {
    const event = row.payload?.event as { params?: { item?: Record<string, unknown> } } | undefined;
    const item = event?.params?.item;
    if (!item || !['userMessage', 'agentMessage'].includes(String(item.type))) continue;
    const content = Array.isArray(item.content) ? item.content as Array<{ text?: string; type?: string }> : [];
    const text = typeof item.text === 'string' ? item.text : content.filter((part) => part.type === 'text' || part.type === 'inputText').map((part) => part.text ?? '').join('\n');
    if (text.trim()) messages.push(`${item.type === 'userMessage' ? '用户' : '助手'}：${text}`);
  }
  const combined = messages.join('\n\n');
  return combined.length > 24_000 ? `（原文较长，以下仅保留最近片段，请补充遗漏的目标与约束）\n${combined.slice(-24_000)}` : combined;
}

export function CodexApiModelSelector(props: Props) {
  const { message } = App.useApp();
  const [catalog, setCatalog] = useState<{ enabled: boolean; personal: boolean; models: Model[] }>();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState('api');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState('');
  const [effort, setEffort] = useState('');
  const [saving, setSaving] = useState(false);
  const [legacySaving, setLegacySaving] = useState(false);
  const [transfer, setTransfer] = useState(false);
  const [summary, setSummary] = useState('');
  const [summaryLoading, setSummaryLoading] = useState(false);
  const transferRequest = useRef('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const latestChat = useRef(props.chatId);
  latestChat.current = props.chatId;
  const load = useCallback(async () => {
    const chatId = props.chatId;
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/codex-models`), { cache: 'no-store' });
      const result = await response.json();
      if (result.ok && latestChat.current === chatId) setCatalog(result);
    } catch { /* The existing selector remains usable if optional metadata fails. */ }
  }, [props.chatId]);
  useEffect(() => {
    void load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [load]);
  useEffect(() => {
    if (!props.request.sequence) return;
    const requested = props.request.model ?? props.settings.model ?? props.currentModel ?? '';
    setSelected(requested);
    setEffort([...props.models, ...(catalog?.models ?? [])].find((entry) => (entry.model ?? entry.id) === requested)?.defaultReasoningEffort ?? '');
    setTab(requested.startsWith('weacon-api:') ? 'api' : 'native');
    setOpen(true);
  }, [props.request]);
  const allModels = [...props.models.filter((model) => !(model.model ?? model.id ?? '').startsWith('weacon-api:')), ...(catalog?.models ?? [])];
  const display = codexDisplaySelection(allModels, props.settings, { model: props.currentModel, effort: props.currentEffort });
  const model = allModels.find((entry) => (entry.model ?? entry.id) === selected);
  const efforts = model?.supportedReasoningEfforts?.flatMap((entry) => entry.reasoningEffort ? [entry.reasoningEffort] : []) ?? [];
  const active = catalog?.enabled || catalog?.personal || props.settings.model?.startsWith('weacon-api:');
  // Finish the existing selector's save before replacing it. Unmounting it
  // early suppresses both onSaved and its parent's saving-state release.
  if (!active || legacySaving) return <CodexModelEffortSelector {...props} onSavingChange={(value) => {
    setLegacySaving(value);
    props.onSavingChange(value);
  }} />;

  async function save(newChat = false) {
    if (saving || props.disabled || !selected) return;
    setSaving(true); props.onSavingChange(true);
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(props.chatId)}/codex-models`), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: selected, effort, newChat, summary: newChat ? summary : undefined, requestId: newChat ? transferRequest.current : undefined }),
      });
      const result = await response.json();
      if (!mounted.current) return;
      if (result.code === 'SOURCE_SWITCH_REQUIRED') { await prepareTransfer(); return; }
      if (!response.ok || !result.ok) throw new Error(result.error || '模型保存失败');
      if (result.chatId) { setTransfer(false); props.onChatCreated?.(result.chatId); }
      else {
        props.onSaved({ model: result.settings.model, effort: result.settings.effort });
        setCatalog((current) => current ? { ...current, personal: Boolean(result.settings.codexApi) } : current);
        message.success('模型已保存，下一轮生效');
      }
      setOpen(false);
    } catch (failure) { if (mounted.current) message.error(failure instanceof Error ? failure.message : '模型保存失败'); }
    finally { if (mounted.current) { setSaving(false); props.onSavingChange(false); } }
  }
  async function prepareTransfer() {
    transferRequest.current = crypto.randomUUID();
    setSummary(''); setTransfer(true); setSummaryLoading(true);
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(props.chatId)}/history`), { cache: 'no-store' });
      const result = await response.json();
      if (!result.ok) throw new Error(result.error);
      if (mounted.current) setSummary(historySummary(result.events ?? []));
    } catch { if (mounted.current) message.info('未能读取原文，请手动填写任务目标、进展、约束和下一步'); }
    finally { if (mounted.current) setSummaryLoading(false); }
  }
  const choices = allModels.filter((entry) => {
    const id = entry.model ?? entry.id ?? '';
    return id.startsWith('weacon-api:') === (tab === 'api') && `${entry.displayName ?? ''} ${id} ${(entry as Model).upstreamModelId ?? ''}`.toLowerCase().includes(search.toLowerCase());
  });
  const groups = [...new Set(choices.map((entry) => (entry as Model).providerId ?? 'native'))].map((providerId) => ({
    label: providerId === 'native' ? '原有模型' : choices.find((entry) => (entry as Model).providerId === providerId)?.displayName?.split(' · ').at(-1) ?? '个人 API',
    options: choices.filter((entry) => ((entry as Model).providerId ?? 'native') === providerId).map((entry) => ({ value: entry.model ?? entry.id, label: entry.displayName ?? entry.model ?? entry.id })),
  }));
  return <>
    <Popover trigger="click" placement="topRight" open={open && !props.disabled} onOpenChange={(value) => {
      setOpen(value);
      if (value) { void load(); setSelected(display.model); setEffort(display.effort ?? ''); setTab(display.model.startsWith('weacon-api:') && catalog?.enabled ? 'api' : 'native'); }
    }} content={<Space direction="vertical" style={{ width: 360, maxWidth: '80vw' }}>
      <Typography.Text strong>选择 Codex 模型</Typography.Text>
      {!catalog?.enabled && <Alert type="info" message="个人 API 已关闭。可启用配置，或通过摘要切回原有模型。" />}
      <Tabs activeKey={tab} onChange={setTab} items={[{ key: 'api', label: '个人 API', disabled: !catalog?.enabled }, { key: 'native', label: '原有模型' }]} />
      <Input aria-label="搜索模型" placeholder="搜索名称或 Model ID" value={search} onChange={(event) => setSearch(event.target.value)} />
      <Select aria-label="选择模型" style={{ width: '100%' }} value={selected || undefined} options={groups} placeholder="选择模型"
        onChange={(value) => { setSelected(value); const target = allModels.find((entry) => (entry.model ?? entry.id) === value); setEffort(target?.defaultReasoningEffort ?? ''); }} />
      <Select aria-label="推理强度" style={{ width: '100%' }} value={effort} options={(efforts.length ? efforts : ['']).map((value) => ({ value, label: value || '服务商默认' }))} onChange={setEffort} />
      {selected.startsWith('weacon-api:') && <Typography.Text type="secondary">费用使用你的 API Key{(model as Model)?.images ? ' · 声明支持图片输入' : ''}</Typography.Text>}
      <Typography.Text type="secondary">下一轮生效，当前回复继续使用原模型。跨来源和不兼容的压缩上下文需要摘要新建对话。</Typography.Text>
      <Space><Button type="primary" loading={saving} disabled={!selected || props.disabled} onClick={() => void save()}>应用</Button>
        <Button disabled={saving || !selected || props.disabled} onClick={() => void prepareTransfer()}>摘要新建对话</Button></Space>
      <Link href="/settings">管理模型配置</Link>
    </Space>}>
      <ChatComposerSelectorButton
        disabled={props.disabled}
        aria-label="Codex 个人 API 模型选择"
        expanded={open}
        saving={saving}
        showArrow={false}
        label={display.label + (display.model.startsWith('weacon-api:') && !display.label.includes('个人 API') ? ' · 个人 API' : '')}
      />
    </Popover>
    <Modal title="使用可读摘要新建对话并切换" open={transfer} width={760} confirmLoading={saving} okText="新建对话" cancelText="取消" okButtonProps={{ disabled: summaryLoading || !summary.trim() }} onOk={() => void save(true)} onCancel={() => { if (!saving) setTransfer(false); }}>
      <Alert type="info" message="原对话和工作区保留。请检查下方原文片段并整理为摘要；新对话的第一轮会携带这份摘要，由你发送后开始。" />
      <Input.TextArea aria-label="可读摘要" disabled={summaryLoading || saving} rows={14} maxLength={32_000} showCount value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="任务目标、已完成内容、重要决策和约束、下一步" />
    </Modal>
  </>;
}
