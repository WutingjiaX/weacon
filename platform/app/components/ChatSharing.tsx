'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Flex, Spin, Switch, Typography } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import { CHAT_SHARING_CHANGED_EVENT } from '../lib/chatSharingEvents';
import { withBase } from '../lib/basePath';
import { taskChatHref } from '../tasks-navigation';
import { space } from '@/theme/tokens';

interface SharingState {
  allowSharedContinue: boolean;
  canManage: boolean;
}

export function ChatSharing({ taskId, chatId, hasLineage, onChanged }: {
  taskId: string;
  chatId: string;
  hasLineage: boolean;
  onChanged?: (chatId: string, enabled: boolean) => void;
}) {
  const { message } = App.useApp();
  const [state, setState] = useState<SharingState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    generation.current += 1;
    setState(null);
    setError(null);
    setSaving(false);
    void fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/sharing`), { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok || !body.ok) throw new Error(body.error || '分享设置加载失败');
        if (!controller.signal.aborted) setState({ allowSharedContinue: body.allowSharedContinue === true, canManage: body.canManage === true });
      }).catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => { controller.abort(); generation.current += 1; };
  }, [chatId, revision]);

  useEffect(() => {
    const refresh = (event: Event) => {
      if ((event as CustomEvent<{ chatId: string }>).detail?.chatId === chatId) setRevision((value) => value + 1);
    };
    window.addEventListener(CHAT_SHARING_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(CHAT_SHARING_CHANGED_EVENT, refresh);
  }, [chatId]);

  const update = async (enabled: boolean) => {
    if (!state?.canManage || saving) return;
    const requestGeneration = generation.current;
    setSaving(true);
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/sharing`), {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ allowSharedContinue: enabled }),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error || '分享设置保存失败');
      if (generation.current !== requestGeneration) return;
      setState({ allowSharedContinue: body.allowSharedContinue === true, canManage: body.canManage === true });
      onChanged?.(chatId, body.allowSharedContinue === true);
    } catch (failure) {
      if (generation.current === requestGeneration) message.error(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (generation.current === requestGeneration) setSaving(false);
    }
  };

  if (error) return <Alert type="error" showIcon message={error} action={<Button size="small" onClick={() => setRevision((value) => value + 1)}>重试</Button>} style={{ margin: space[3] }} />;
  if (!state) return <Flex justify="center" style={{ padding: space[5] }}><Spin /></Flex>;
  return <Flex vertical gap={space[3]} style={{ padding: space[4] }}>
    <Flex align="center" justify="space-between" gap={space[3]}>
      <Typography.Text>支持其他人续聊</Typography.Text>
      <Switch aria-label="支持其他人续聊" checked={state.allowSharedContinue} disabled={!state.canManage} loading={saving} onChange={(enabled) => void update(enabled)} />
    </Flex>
    <Typography.Text type="secondary">开启后，其他已登录用户可以通过链接继续此对话，使用当前对话的模型、执行权限和工作目录。</Typography.Text>
    {!state.canManage && <Typography.Text type="secondary">仅对话所有者可以修改分享设置。</Typography.Text>}
    {hasLineage && <Typography.Text type="secondary">已登录用户可通过链接查看当前对话和右侧的「调用链」。无权查看的关联对话只显示调用关系。</Typography.Text>}
    <Button icon={<CopyOutlined />} onClick={() => {
      void navigator.clipboard.writeText(new URL(withBase(taskChatHref(taskId, chatId)), window.location.origin).href)
        .then(() => message.success('对话链接已复制'))
        .catch(() => message.error('复制失败，请复制浏览器地址栏中的链接'));
    }}>复制当前对话链接</Button>
  </Flex>;
}
