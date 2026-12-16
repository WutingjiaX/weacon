'use client';

import { useEffect, useState } from 'react';
import { Alert, App, Button, Empty, Flex, List, Modal, Select, Skeleton, Switch, Typography } from 'antd';
import type { DispatchAccess, SharedDevbox } from '@/module/team-digital-employees/types';
import { space } from '@/theme/tokens';
import { teamApi } from '../lib/teamApi';

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '请求失败，请稍后重试';
}

export default function OrchestratorDispatchAccessModal({ teamId, devbox, onClose }: {
  teamId: number;
  devbox: SharedDevbox;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const [access, setAccess] = useState<DispatchAccess>();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    teamApi.getOrchestratorDispatchAccess(teamId, devbox.id, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) {
          setAccess(data);
          setSelected(data.allowedTaskIds);
        }
      },
      (failure: unknown) => { if (!controller.signal.aborted) setError(errorMessage(failure)); },
    );
    return () => controller.abort();
  }, [teamId, devbox.id, attempt]);

  async function saveTasks() {
    setPending(true);
    try {
      const data = await teamApi.setOrchestratorDispatchTasks(teamId, devbox.id, selected);
      setAccess(data);
      setSelected(data.allowedTaskIds);
      message.success('派单范围已保存');
    } catch (failure) {
      message.error(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  async function setChatAccess(chatId: string, enabled: boolean) {
    setPending(true);
    try {
      await teamApi.setOrchestratorDispatchChat(teamId, chatId, enabled);
      setAccess(current => current && { ...current, chats: current.chats.map(chat => chat.id === chatId ? { ...chat, allowed: enabled } : chat) });
    } catch (failure) {
      message.error(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal title={`派单授权 · ${devbox.name}`} open onCancel={() => { if (!pending) onClose(); }} footer={null}>
      {error ? <Alert type="error" showIcon title={error} action={<Button onClick={() => {
        setError(undefined); setAttempt(value => value + 1);
      }}>重试</Button>} /> : !access ? <Skeleton active /> : (
        <Flex vertical gap={space[5]}>
          {devbox.isMine && <Flex vertical gap={space[2]}>
            <Typography.Text strong>允许派单的 Task</Typography.Text>
            <Typography.Text type="secondary">Orchestrator 会使用所选 Task 的工作区和工具权限创建对话。</Typography.Text>
            <Select mode="multiple" maxCount={64} aria-label="允许派单的 Task" placeholder="选择已就绪的个人 Task"
              options={access.tasks.map(({ id, name }) => ({ value: id, label: name }))} value={selected}
              onChange={setSelected} disabled={pending} showSearch={{ optionFilterProp: 'label' }} />
            <Flex justify="end"><Button type="primary" loading={pending} onClick={() => { void saveTasks(); }}>保存 Task 范围</Button></Flex>
          </Flex>}
          <Flex vertical gap={space[2]}>
            <Typography.Text strong>授权已有对话</Typography.Text>
            <Typography.Text type="secondary">开放后，Orchestrator 可以续聊和检索该对话。</Typography.Text>
            <List
              dataSource={access.chats}
              pagination={access.chats.length > 6 ? { pageSize: 6, size: 'small' } : false}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="允许派单的 Task 中暂无你拥有的对话" /> }}
              renderItem={chat => <List.Item actions={[<Switch key="grant" aria-label={`授权 ${chat.name}`}
                checked={chat.allowed} disabled={pending} onChange={enabled => { void setChatAccess(chat.id, enabled); }} />]}>
                {chat.name}
              </List.Item>}
            />
          </Flex>
        </Flex>
      )}
    </Modal>
  );
}
