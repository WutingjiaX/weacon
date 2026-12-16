'use client';

import { Flex, Radio, Select, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { withBase } from '../../lib/basePath';
import { useTeamSpace } from '../../(shell)/TeamSpaceContext';
import type { AgentBoundWorkspace, AgentDevboxGrant, AgentRepositoryTemplate } from '../../../module/agent-configs/types';

export type AgentDispatchValues = { repositoryTemplate?: AgentRepositoryTemplate | null; devboxIds?: string[]; boundWorkspace?: AgentBoundWorkspace | null };
type Options = {
  available: boolean;
  bindingAvailable?: boolean;
  templates: (AgentRepositoryTemplate & { name: string })[];
  devboxes: { id: string; name: string; owner: string | null; status: string; private?: boolean }[];
};
type TaskOption = { taskId: string; name: string };

export function workspaceBindingComplete(value?: AgentDispatchValues): boolean {
  return !value?.boundWorkspace || Boolean(value.boundWorkspace.devboxId && value.boundWorkspace.taskId);
}

export function AgentDispatchFields({ teamId, value = {}, agentOnlyDevboxes, onChange, disabled }: {
  agentOnlyDevboxes?: AgentDevboxGrant[];
  teamId?: number; value?: AgentDispatchValues; onChange?: (value: AgentDispatchValues) => void; disabled?: boolean;
}) {
  const { selectedTeam } = useTeamSpace();
  const [result, setResult] = useState<{ key: string; options?: Options; error?: string }>();
  const [taskResult, setTaskResult] = useState<{ key: string; tasks?: TaskOption[]; error?: string }>();
  const key = `${teamId ?? 'personal'}:${selectedTeam?.id ?? ''}`;
  const path = `/api/agent-configs/dispatch-options${teamId ? `?teamId=${teamId}` : ''}`;
  useEffect(() => {
    const controller = new AbortController();
    void fetch(withBase(path), { signal: controller.signal }).then(async (response) => {
      const body = await response.json();
      if (!response.ok || body.ok !== true) throw new Error(body.error || '无法加载派发配置');
      if (!controller.signal.aborted) setResult({ key, options: body });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ key, error: error instanceof Error ? error.message : '无法加载派发配置' });
    });
    return () => controller.abort();
  }, [key, path]);
  const current = result?.key === key ? result : undefined;
  const options = current?.options;
  const workspace = value.boundWorkspace;
  const devboxId = workspace?.devboxId;
  const taskKey = `${key}:${devboxId ?? ''}`;
  const canLoadTasks = Boolean(options?.bindingAvailable && options.devboxes.some((device) => device.id === devboxId));
  useEffect(() => {
    if (!devboxId || !canLoadTasks) return;
    const controller = new AbortController();
    const url = `${path}${path.includes('?') ? '&' : '?'}devboxId=${encodeURIComponent(devboxId)}`;
    void fetch(withBase(url), { signal: controller.signal }).then(async (response) => {
      const body = await response.json();
      if (!response.ok || !Array.isArray(body.tasks)) throw new Error(body.error || '无法加载 Task');
      if (!controller.signal.aborted) setTaskResult({ key: taskKey, tasks: body.tasks });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setTaskResult({ key: taskKey, error: error instanceof Error ? error.message : '无法加载 Task' });
    });
    return () => controller.abort();
  }, [canLoadTasks, devboxId, path, taskKey]);
  if (options && !options.available) return null;
  const templates = (options?.templates ?? []).map((template) => ({ value: template.id, label: template.name }));
  const selected = value.repositoryTemplate;
  if (selected && !templates.some((option) => option.value === selected.id)) {
    templates.push({ value: selected.id, label: selected.name ?? `模板 #${selected.id}` });
  }
  const selectedIds = workspace ? (workspace.devboxId ? [workspace.devboxId] : []) : value.devboxIds ?? [];
  const devices = (options?.devboxes ?? []).map((device) => ({ value: device.id,
    label: [device.name, device.private ? '我的 · 未共享给本团队' : device.owner, device.status === 'online' ? '在线' : '离线'].filter(Boolean).join(' · '), disabled: false }));
  for (const id of selectedIds) {
    if (devices.some((device) => device.value === id)) continue;
    const grant = agentOnlyDevboxes?.find(box => box.id === id && box.taskId === (workspace?.taskId ?? ''));
    if (grant) {
      devices.push({ value: id, label: `${id} · 仅此 Agent 可用 · ${grant.status === 'online' ? '在线' : '离线'}`, disabled: Boolean(workspace) });
    } else {
      devices.push({ value: id, label: options ? `${id} · 已失效` : id, disabled: true });
    }
  }
  const privateSelection = options?.devboxes.filter(device => device.private && selectedIds.includes(device.id)) ?? [];
  const missingGrant = !onChange && privateSelection.some(device =>
    !agentOnlyDevboxes?.some(box => box.id === device.id && box.taskId === (workspace?.taskId ?? '')));
  const editable = Boolean(onChange && options) && !disabled;
  const taskState = taskResult?.key === taskKey ? taskResult : undefined;
  const tasks = (taskState?.tasks ?? []).map((task) => ({ value: task.taskId, label: `${task.name} · ${task.taskId.slice(0, 8)}`, disabled: false }));
  if (workspace?.taskId && !tasks.some(({ value: id }) => id === workspace.taskId)) {
    tasks.push({ value: workspace.taskId, label: taskState?.tasks ? `${workspace.taskId} · 已失效` : workspace.taskId, disabled: true });
  }
  return <Flex vertical gap="small">
    {(options?.bindingAvailable || workspace) ? <>
      <Typography.Text type="secondary">派发工作区</Typography.Text>
      <Radio.Group aria-label="派发工作区" value={workspace ? 'bound' : 'new'} disabled={!editable}
        options={[{ value: 'new', label: '每次新建工作区' }, { value: 'bound', label: '绑定指定工作区' }]}
        onChange={(event) => onChange?.({ ...value, boundWorkspace: event.target.value === 'bound' ? { devboxId: '', taskId: '' } : null })} />
    </> : null}
    {workspace ? <>
      <Typography.Text type="secondary">DevBox</Typography.Text>
      <Select aria-label="绑定工作区 DevBox" options={devices} value={workspace.devboxId || undefined} optionFilterProp="label" showSearch
        loading={!current} disabled={!editable} placeholder="选择 DevBox"
        onChange={(devboxId) => onChange?.({ ...value, boundWorkspace: { devboxId, taskId: '' } })} />
      <Typography.Text type="secondary">Task</Typography.Text>
      <Select aria-label="绑定工作区 Task" options={tasks} value={workspace.taskId || undefined} optionFilterProp="label" showSearch
        loading={canLoadTasks && !taskState} disabled={!editable || !canLoadTasks || Boolean(taskState?.error)} placeholder="选择就绪的 Task"
        onChange={(taskId) => onChange?.({ ...value, boundWorkspace: { devboxId: workspace.devboxId, taskId } })} />
      {taskState?.error ? <Typography.Text type="danger">{taskState.error}</Typography.Text> : null}
    </> : <>
      <Typography.Text type="secondary">Repo 模板</Typography.Text>
      <Select aria-label="Repo 模板" value={selected?.id} options={templates} optionFilterProp="label" showSearch allowClear
        loading={!current} disabled={!editable} placeholder={!teamId && !selectedTeam ? '请先选择团队空间' : '选择团队 Repo 模板'}
        onChange={(id) => onChange?.({ ...value, repositoryTemplate: options?.templates.find((template) => template.id === id) ?? null })} />
      <Typography.Text type="secondary">DevBox 列表</Typography.Text>
      <Select mode="multiple" aria-label="DevBox 列表" value={value.devboxIds ?? []} options={devices}
        optionFilterProp="label" allowClear loading={!current} disabled={!editable} placeholder="按优先顺序选择 DevBox"
        onChange={(devboxIds) => onChange?.({ ...value, devboxIds })} />
    </>}
    {missingGrant ? <Typography.Text type="warning">
      未共享的 DevBox 中有设备未授权给此 Agent。请先移除并保存，再重新添加。
    </Typography.Text> : teamId && privateSelection.length > 0 ? <Typography.Text type="secondary">
      {workspace ? '团队成员可通过此 Agent 在指定 Task 中发起对话。' : '团队成员可通过此 Agent 在所选机器上创建工作区并执行任务。'}
      不会开启整机共享。
    </Typography.Text> : null}
    {current?.error ? <Typography.Text type="danger">{current.error}</Typography.Text> : null}
  </Flex>;
}
