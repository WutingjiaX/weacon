'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Input, Modal, Select, Typography, theme } from 'antd';
import type { ChatProvider } from '@/module/tasks/providers';
import { ChatAttachmentPicker, ChatResourceDropOverlay, useChatImagePaste, useChatResourceDrop } from './ChatResources';
import { CHAT_PROVIDER_NAMES, createBoardChat, probeBoardProviders, type BoardChatAttempt, type BoardCreationTask } from '../lib/boardChatCreation';
import { useBoardImageDrafts } from '../lib/useBoardImageDrafts';
import { resolveComposerSubmitIntent } from '../lib/composerSubmitIntent.mjs';
import { taskChatHref } from '../tasks-navigation';
import { withBase } from '../lib/basePath';
import { radius, space, typography } from '@/theme/tokens';

export function CreateChatTaskModal({ tasks, onCancel, onCreated, onChanged }: {
  tasks: BoardCreationTask[];
  onCancel: () => void;
  onCreated: () => void;
  onChanged: () => void;
}) {
  const { message } = App.useApp();
  const { token } = theme.useToken();
  const [taskId, setTaskId] = useState(tasks[0]?.taskId);
  const task = tasks.find((item) => item.taskId === taskId);
  const [provider, setProvider] = useState<ChatProvider>();
  const [options, setOptions] = useState<Awaited<ReturnType<typeof probeBoardProviders>>>([]);
  const [probing, setProbing] = useState(true);
  const [capabilityTaskId, setCapabilityTaskId] = useState<string>();
  const [probeError, setProbeError] = useState('');
  const [revision, setRevision] = useState(0);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [locked, setLocked] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const inFlight = useRef(false);
  const attempt = useRef<BoardChatAttempt | null>(null);
  const { images, addFiles, removeImage } = useBoardImageDrafts();
  useEffect(() => {
    let cancelled = false;
    setOptions([]); setProbeError(''); setProbing(true);
    if (!task) { setProbing(false); return; }
    void probeBoardProviders(task.agentId).then((next) => {
      if (cancelled) return;
      setOptions(next);
      setCapabilityTaskId(task.taskId);
      setProvider((current) => next.some((item) => item.provider === current) ? current : next[0]?.provider);
    }).catch((cause) => { if (!cancelled) setProbeError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!cancelled) setProbing(false); });
    return () => { cancelled = true; };
  }, [task?.agentId, task?.taskId, revision]);
  const supportsImages = options.some((item) => item.provider === provider && item.images);
  const disabled = busy || uncertain;
  const { onPaste } = useChatImagePaste({ uploadFiles: addFiles, supported: supportsImages, disabled });
  const { dragActive, dropHandlers } = useChatResourceDrop({ uploadFiles: addFiles, disabled: disabled || !supportsImages });
  const canSubmit = Boolean(task && provider && options.some((item) => item.provider === provider)
    && capabilityTaskId === task.taskId && !probing && !disabled && (prompt.trim() || images.length) && (!images.length || supportsImages));
  const submit = async () => {
    if (!canSubmit || !task || !provider || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError('');
    const current = attempt.current ?? { taskId: task.taskId, provider, requestId: crypto.randomUUID(), resources: {} };
    attempt.current = current;
    try {
      await createBoardChat({ task, provider, prompt, images, attempt: current });
      message.success('任务已创建，Agent 已开始处理');
      onCreated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setLocked(Boolean(current.chatId || current.createUnknown));
      setUncertain(Boolean(current.createUnknown || current.sendState === 'unknown'));
      if (current.chatId || current.createUnknown) onChanged();
      else attempt.current = null;
    } finally { inFlight.current = false; setBusy(false); }
  };
  const fieldStyle = { display: 'flex', flexDirection: 'column' as const, gap: space[2], minWidth: 0 };
  return <Modal open centered title="创建任务" width={680} okText="确认创建" cancelText="取消" confirmLoading={busy}
    okButtonProps={{ disabled: !canSubmit }} onOk={() => void submit()} onCancel={onCancel}
    closable={!busy} maskClosable={!busy} keyboard={!busy} cancelButtonProps={{ disabled: busy }}
    styles={{
      body: { maxHeight: '65dvh', overflowY: 'auto', paddingTop: space[4], paddingBottom: space[4] },
      footer: { marginTop: 0, paddingTop: space[4], borderTop: `1px solid ${token.colorBorderSecondary}` },
    }}
    footer={(buttons) => <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: space[3] }}>
      <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.sm }}>Ctrl / ⌘ + Enter 创建</Typography.Text>
      <div style={{ display: 'flex', gap: space[2], marginLeft: 'auto' }}>{buttons}</div>
    </div>}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: space[5] }}>
      {tasks.length === 1 && <div style={{ ...fieldStyle, gap: space[1], padding: space[3], borderRadius: radius.md, background: token.colorFillAlter }}>
        <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.sm }}>所属 Task</Typography.Text>
        <Typography.Text strong style={{ overflowWrap: 'anywhere' }}>{task?.name}</Typography.Text>
      </div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: space[4] }}>
        {tasks.length > 1 && <div style={fieldStyle}>
          <label htmlFor="create-chat-task"><Typography.Text strong>所属 Task</Typography.Text></label>
          <Select id="create-chat-task" aria-label="所属 Task" value={taskId}
            options={tasks.map((item) => ({ value: item.taskId, label: item.name }))} onChange={setTaskId} disabled={busy || locked} style={{ width: '100%' }} />
        </div>}
        <div style={fieldStyle}>
          <label htmlFor="create-chat-agent"><Typography.Text strong>Agent</Typography.Text></label>
          <Select id="create-chat-agent" aria-label="Agent" placeholder="选择 AI Agent" value={provider} loading={probing}
            options={options.map((item) => ({ value: item.provider, label: CHAT_PROVIDER_NAMES[item.provider] }))}
            onChange={setProvider} disabled={probing || busy || locked} style={{ width: '100%' }} />
        </div>
      </div>
      {probeError ? <Alert type="error" title={probeError} action={<Button size="small" onClick={() => setRevision((value) => value + 1)}>重试</Button>} /> : null}
      {error ? <Alert type="error" title={error} description={attempt.current?.chatId
        ? <a href={withBase(taskChatHref(attempt.current.taskId, attempt.current.chatId))} target="_blank" rel="noreferrer">查看已创建的对话</a> : undefined} /> : null}
      <div style={fieldStyle}>
        <label htmlFor="create-chat-prompt"><Typography.Text strong>任务描述</Typography.Text></label>
        <div {...dropHandlers} style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: space[3] }}>
          <ChatResourceDropOverlay visible={dragActive} />
          <Input.TextArea id="create-chat-prompt" aria-label="Prompt" className="weacon-chat-composer" value={prompt} onChange={(event) => setPrompt(event.target.value)}
            placeholder={supportsImages ? '描述你希望 Agent 完成的任务，可粘贴或拖入图片' : '描述你希望 Agent 完成的任务'}
            autoSize={{ minRows: 6, maxRows: 12 }} disabled={disabled}
            style={{ padding: space[3], lineHeight: typography.lineHeight.relaxed, resize: 'none' }}
            onPaste={onPaste} onKeyDown={(event) => {
              const intent = resolveComposerSubmitIntent(event, true);
              if (intent === 'ignore') event.preventDefault();
              if (intent === 'steer') { event.preventDefault(); void submit(); }
            }} />
          <ChatAttachmentPicker chatId="" resources={images.map((image) => ({ resourceId: image.id, kind: 'image',
            fileName: image.file.name, mimeType: image.file.type, byteSize: image.file.size }))}
            getPreviewUrl={(resource) => images.find((image) => image.id === resource.resourceId)?.previewUrl ?? ''}
            accept="image/*" uploadFiles={addFiles} removeResource={(resource) => removeImage(resource.resourceId)}
            uploading={false} disabled={disabled} uploadDisabled={!supportsImages} />
        </div>
        <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.sm }}>
          {probing ? '正在检测 Agent 图片能力…' : supportsImages ? '支持选择、粘贴或拖入图片，最多 4 张，每张不超过 10 MB。' : '当前 Agent 暂不支持图片附件。'}
        </Typography.Text>
      </div>
      {images.length && !supportsImages ? <Alert type="warning" title="所选 Agent 不支持图片，请切换 Agent 或移除图片" /> : null}
      <Typography.Text type="secondary" style={{ fontSize: typography.fontSize.sm }}>创建后 Agent 将开始处理，看板自动刷新，当前页面保持打开。</Typography.Text>
    </div>
  </Modal>;
}
