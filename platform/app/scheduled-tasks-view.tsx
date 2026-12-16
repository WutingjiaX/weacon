'use client';

import { ArrowLeftOutlined, ClockCircleOutlined, DeleteOutlined, PlayCircleOutlined, PlusOutlined } from '@ant-design/icons';
import { Alert, Avatar, Button, Card, DatePicker, Empty, Form, Input, InputNumber, Modal, Popconfirm, Radio, Select, Space, Spin, Switch, Tag, TimePicker, Tooltip, Typography, message } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { withBase } from './lib/basePath';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { useIsMobile } from './lib/useIsMobile';
import { databaseUtc, MAX_INTERVAL_MINUTES, type ScheduleFrequency } from '@/module/scheduled-tasks/time';

const { Paragraph, Text, Title } = Typography;
type Provider = import('@/module/tasks/providers').ChatProvider;
type ScheduleFilter = 'all' | 'recurring' | 'once';
interface Schedule {
  schedule_id: string; name: string; enabled: boolean | number; agent_id: string | null; task_id: string | null;
  provider: Provider | null; prompt: string | null; frequency: ScheduleFrequency; weekday: number | null;
  time_of_day: string; run_once_at: string | null; once_consumed_at: string | null; next_run_at: string | null;
  interval_start_at?: string | null; interval_minutes?: number | null; interval_end_at?: string | null;
  target_type: 'task' | 'requirement'; team_id: number | null; requirement_id: number | null;
  follower_sso_ids: string[] | string | null;
}
interface Run { trigger_request_id?: string | null; trigger_source?: 'scheduled' | 'manual'; run_id: string; scheduled_for: string; status: 'queued' | 'preparing' | 'dispatching' | 'running' | 'succeeded' | 'failed' | 'unknown'; chat_id: string | null; chat_created: boolean | number; task_id: string | null; error: string | null; misfire: boolean | number }
interface PendingTrigger { scheduleId: string; requestId: string; configSignature: string }
interface Agent { agent_id: string; name: string | null; hostname: string | null; status: string }
interface Task { task_id: string; agent_id: string; name: string; status: string; archived_at: string | null }
interface SchedulerHealth { release_id: string | null; last_tick_at: string; last_success_at: string | null; last_error: string | null; due_count: number; oldest_due_at: string | null }
interface FormValues {
  name: string; targetType: 'task' | 'requirement'; teamId?: number; requirementId?: number; followerSsoIds: string[];
  agentId?: string; taskId?: string; provider?: Provider; prompt: string;
  frequency: ScheduleFrequency; weekday?: number; timeOfDay: string; runOnceAt?: string;
  intervalStartAt?: string; intervalMinutes?: number; intervalEndMode: 'forever' | 'date'; intervalEndAt?: string;
}
interface Requirement { id: number; name: string }
interface TeamMember { user_id: string; name: string | null; username: string | null; email: string | null; avatar: string | null }

const providers: Array<{ value: Provider; label: string }> = [
  { value: 'claude-code', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }, { value: 'traex', label: 'TraeX' }, { value: 'pi', label: 'Pi' }, { value: 'dsh', label: 'DeepSeek Harness' },
];
const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map((label, index) => ({ label, value: index + 1 }));

function shanghaiDateTime(value: string | null | undefined): string {
  const instant = value ? databaseUtc(value) : null;
  if (!instant) return '';
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function scheduleSummary(schedule: Schedule): string {
  if (schedule.frequency === 'once') return schedule.once_consumed_at
    ? `一次 · 已触发 · ${shanghaiDateTime(schedule.run_once_at)}`
    : `一次 · ${shanghaiDateTime(schedule.run_once_at) || '未设置时间'}`;
  if (schedule.frequency === 'weekly') return `${weekdays.find((item) => item.value === schedule.weekday)?.label ?? '每周'} · ${schedule.time_of_day}`;
  if (schedule.frequency === 'interval') return `每 ${schedule.interval_minutes} 分钟 · ${schedule.interval_end_at ? `至 ${shanghaiDateTime(schedule.interval_end_at)}` : '永久'}`;
  return `每天 · ${schedule.time_of_day}`;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(withBase(path), { cache: 'no-store', ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const body = await response.json();
  if (!response.ok || body.ok === false) throw new Error(body.error || '请求失败');
  return body as T;
}

function formSignature(values: Partial<FormValues>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b))));
}

function reconcileTriggerRequest(pending: PendingTrigger | null, runs: Run[]): PendingTrigger | null {
  return pending && runs.some((run) => run.trigger_request_id === pending.requestId) ? null : pending;
}

function triggerResultMessage(runId: string, status: Run['status']): string {
  const labels: Record<Run['status'], string> = {
    queued: '已提交执行', preparing: '该次运行正在准备', dispatching: '该次运行正在派发',
    running: '该次运行正在执行', succeeded: '该次运行已完成',
    failed: '该次运行已失败，请查看执行历史', unknown: '该次运行派发结果待确认',
  };
  return `${labels[status]}（${runId}）`;
}

function scheduleFollowers(schedule: Schedule): string[] {
  if (Array.isArray(schedule.follower_sso_ids)) return schedule.follower_sso_ids;
  if (typeof schedule.follower_sso_ids !== 'string') return [];
  try {
    const parsed = JSON.parse(schedule.follower_sso_ids) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

export default function ScheduledTasksView() {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const router = useRouter();
  const search = useSearchParams();
  const isMobile = useIsMobile();
  const teamSpace = useTeamSpace();
  const teamId = teamSpace.selectedTeam?.id ?? null;
  const [form] = Form.useForm<FormValues>();
  const frequency = Form.useWatch('frequency', form);
  const intervalEndMode = Form.useWatch('intervalEndMode', form);
  const targetType = Form.useWatch('targetType', form);
  const selectedAgentId = Form.useWatch('agentId', form);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [scheduleFilter, setScheduleFilter] = useState<ScheduleFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(search.get('schedule'));
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const [runs, setRuns] = useState<Run[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [availableProviders, setAvailableProviders] = useState<Provider[]>([]);
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [schedulerHealth, setSchedulerHealth] = useState<SchedulerHealth | null>(null);
  const [healthLoaded, setHealthLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [dirty, setDirty] = useState(false);
  const savedForm = useRef('');
  const triggerRequest = useRef<PendingTrigger | null>(null);
  const triggerBusy = useRef(false);
  const [deleting, setDeleting] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [mobileDetailOpen, setMobileDetailOpen] = useState(Boolean(search.get('schedule')));

  const selected = schedules.find((item) => item.schedule_id === selectedId) ?? null;
  const visibleSchedules = schedules.filter((item) => scheduleFilter === 'all'
    || (scheduleFilter === 'once' ? item.frequency === 'once' : item.frequency !== 'once'));
  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const [scheduleBody, agentBody, taskBody] = await Promise.all([
        api<{ schedules: Schedule[]; schedulerHealth: SchedulerHealth | null }>('/api/scheduled-tasks'), api<{ agents: Agent[] }>('/api/agents'), api<{ tasks: Task[] }>('/api/tasks'),
      ]);
      setSchedules(scheduleBody.schedules); setSchedulerHealth(scheduleBody.schedulerHealth); setHealthLoaded(true); setAgents(agentBody.agents); setTasks(taskBody.tasks);
      if (teamId) {
        const [requirementBody, teamBody] = await Promise.all([
          api<{ requirements: Requirement[] }>(`/api/teams/${teamId}/requirements`),
          api<{ detail: { members: TeamMember[] } }>(`/api/teams/${teamId}`),
        ]);
        setRequirements(requirementBody.requirements); setTeamMembers(teamBody.detail.members);
      } else { setRequirements([]); setTeamMembers([]); }
      setSelectedId((current) => current && scheduleBody.schedules.some((item) => item.schedule_id === current)
        ? current : scheduleBody.schedules[0]?.schedule_id ?? null);
    } catch (error) { setLoadFailed(true); message.error(error instanceof Error ? error.message : String(error)); }
    finally { setLoading(false); }
  }, [teamId]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!selected) { form.resetFields(); setRuns([]); setDirty(false); return; }
    form.setFieldsValue({
      name: selected.name, targetType: selected.target_type || 'task', teamId: teamId ?? undefined,
      requirementId: selected.team_id === teamId ? selected.requirement_id ?? undefined : undefined,
      followerSsoIds: selected.team_id === teamId
        ? scheduleFollowers(selected).filter((id) => id !== teamSpace.user?.id && id !== teamSpace.user?.email)
        : [], agentId: selected.agent_id ?? undefined,
      taskId: selected.task_id ?? undefined, provider: selected.provider ?? undefined, prompt: selected.prompt ?? '',
      frequency: selected.frequency, weekday: selected.weekday ?? 1, timeOfDay: selected.frequency === 'interval' ? '09:00' : selected.time_of_day,
      runOnceAt: shanghaiDateTime(selected.run_once_at) || undefined,
      intervalStartAt: shanghaiDateTime(selected.interval_start_at) || undefined,
      intervalMinutes: selected.interval_minutes ?? undefined,
      intervalEndMode: selected.interval_end_at ? 'date' : 'forever',
      intervalEndAt: shanghaiDateTime(selected.interval_end_at) || undefined,
    });
    savedForm.current = formSignature(form.getFieldsValue(true));
    setDirty(false);
  }, [form, selected?.schedule_id, teamId, teamSpace.user?.id, teamSpace.user?.email]);
  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    const loadRuns = () => void api<{ schedule: Schedule; runs: Run[]; schedulerHealth: SchedulerHealth | null }>(`/api/scheduled-tasks/${selectedId}`)
      .then((body) => {
        if (cancelled) return;
        setRuns(body.runs);
        if (triggerRequest.current?.scheduleId === selectedId) {
          triggerRequest.current = reconcileTriggerRequest(triggerRequest.current, body.runs);
        }
        setSchedulerHealth(body.schedulerHealth);
        setHealthLoaded(true);
        setSchedules((current) => current.map((item) => item.schedule_id === body.schedule.schedule_id ? body.schedule : item));
      })
      .catch(() => undefined);
    loadRuns();
    const timer = window.setInterval(loadRuns, 10_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [form, selectedId]);
  useEffect(() => {
    if (!healthLoaded) return;
    const refreshHealth = () => void api<{ schedulerHealth: SchedulerHealth | null }>('/api/scheduled-tasks')
      .then((body) => setSchedulerHealth(body.schedulerHealth))
      .catch(() => undefined);
    const timer = window.setInterval(refreshHealth, 30_000);
    return () => window.clearInterval(timer);
  }, [healthLoaded]);
  useEffect(() => {
    if (!selectedAgentId) { setAvailableProviders([]); return; }
    void api<{ body?: { result?: { providers?: Record<Provider, { available?: boolean }> } } }>(`/api/agents/${selectedAgentId}/action`, {
      method: 'POST', body: JSON.stringify({ type: 'aiagent-capabilities' }),
    }).then((result) => setAvailableProviders(providers.map((item) => item.value).filter((value) => result.body?.result?.providers?.[value]?.available)))
      .catch(() => setAvailableProviders([]));
  }, [selectedAgentId]);

  const save = useCallback(async () => {
    if (!selected) return;
    try {
      const values = await form.validateFields(); setSaving(true);
      const submittedForm = formSignature(form.getFieldsValue(true));
      const { intervalEndMode, ...fields } = values;
      const body = await api<{ schedule: Schedule }>(`/api/scheduled-tasks/${selected.schedule_id}`, {
        method: 'PUT', body: JSON.stringify({ ...fields, enabled: Boolean(selected.enabled),
          ...(values.frequency === 'interval' ? { intervalEndAt: intervalEndMode === 'date' ? values.intervalEndAt : null } : {}),
        }),
      });
      setSchedules((current) => current.map((item) => item.schedule_id === body.schedule.schedule_id ? body.schedule : item));
      if (selectedIdRef.current === body.schedule.schedule_id) {
        savedForm.current = submittedForm;
        setDirty(formSignature(form.getFieldsValue(true)) !== submittedForm);
      }
      message.success('已保存');
    } catch (error) { if (error instanceof Error) message.error(error.message); }
    finally { setSaving(false); }
  }, [form, selected]);
  const trigger = async () => {
    if (!selected || triggerBusy.current) return;
    if (dirty) { message.warning('请先保存配置，再立即触发'); return; }
    const scheduleId = selected.schedule_id;
    if (triggerRequest.current?.scheduleId !== scheduleId || triggerRequest.current.configSignature !== savedForm.current) {
      triggerRequest.current = { scheduleId, requestId: crypto.randomUUID(), configSignature: savedForm.current };
    }
    const requestId = triggerRequest.current.requestId;
    triggerBusy.current = true;
    setTriggering(true);
    try {
      const result = await api<{ runId: string; status: Run['status'] }>(`/api/scheduled-tasks/${scheduleId}/trigger`, {
        method: 'POST', body: JSON.stringify({ requestId }),
      });
      if (triggerRequest.current?.requestId === requestId) triggerRequest.current = null;
      const feedback = triggerResultMessage(result.runId, result.status);
      if (result.status === 'failed' || result.status === 'unknown') message.warning(feedback);
      else message.success(feedback);
      // History polling can recover a refresh failure without misreporting acceptance as failure.
      const body = await api<{ runs: Run[] }>(`/api/scheduled-tasks/${scheduleId}`).catch(() => null);
      if (body && selectedIdRef.current === scheduleId) setRuns(body.runs);
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { triggerBusy.current = false; setTriggering(false); }
  };
  useShellHeader({ title: '定时任务', fullBleed: true }, []);

  const create = async () => {
    const name = newName.trim(); if (!name) return;
    setCreating(true);
    try {
      const body = await api<{ schedule: Schedule }>('/api/scheduled-tasks', { method: 'POST', body: JSON.stringify({ name }) });
      setSchedules((current) => [body.schedule, ...current]); setSelectedId(body.schedule.schedule_id);
      setScheduleFilter('all');
      setMobileDetailOpen(true);
      router.replace(`/scheduled-tasks?schedule=${encodeURIComponent(body.schedule.schedule_id)}`, { scroll: false });
      setModalOpen(false); setNewName('');
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { setCreating(false); }
  };
  const toggleSchedule = async (schedule: Schedule, nextEnabled: boolean) => {
    setTogglingId(schedule.schedule_id);
    try {
      const body = await api<{ schedule: Schedule }>(`/api/scheduled-tasks/${schedule.schedule_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      setSchedules((current) => current.map((item) => item.schedule_id === body.schedule.schedule_id ? body.schedule : item));
      message.success(nextEnabled ? '定时任务已启用' : '定时任务已关闭');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setTogglingId(null);
    }
  };
  const deleteSchedule = async () => {
    if (!selected) return;
    setDeleting(true);
    try {
      await api<{ ok: true }>(`/api/scheduled-tasks/${selected.schedule_id}`, { method: 'DELETE' });
      const selectedIndex = visibleSchedules.findIndex((item) => item.schedule_id === selected.schedule_id);
      const remaining = schedules.filter((item) => item.schedule_id !== selected.schedule_id);
      const visibleRemaining = visibleSchedules.filter((item) => item.schedule_id !== selected.schedule_id);
      const next = visibleRemaining[Math.max(0, Math.min(selectedIndex, visibleRemaining.length - 1))] ?? null;
      setSchedules(remaining);
      setSelectedId(next?.schedule_id ?? null);
      setRuns([]);
      if (!next) setMobileDetailOpen(false);
      router.replace(next ? `/scheduled-tasks?schedule=${encodeURIComponent(next.schedule_id)}` : '/scheduled-tasks', { scroll: false });
      message.success('定时任务已删除');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  };
  const choose = (id: string) => {
    if (triggerBusy.current) return;
    setSelectedId(id);
    setMobileDetailOpen(true);
    router.replace(`/scheduled-tasks?schedule=${encodeURIComponent(id)}`, { scroll: false });
  };
  const taskOptions = tasks.filter((task) => task.agent_id === selectedAgentId && task.status === 'ready' && !task.archived_at)
    .map((task) => ({ label: task.name, value: task.task_id }));
  const schedulerHealthy = schedulerHealth
    ? Date.now() - new Date(schedulerHealth.last_tick_at).getTime() < 90_000 && !schedulerHealth.last_error
    : false;
  const latestOnceRun = selected?.frequency === 'once' && selected.once_consumed_at
    ? runs.find((run) => run.trigger_source !== 'manual') : null;
  const activeManualRun = runs.some((run) => run.trigger_source === 'manual'
    && !['succeeded', 'failed'].includes(run.status));
  const onceStatus = latestOnceRun
    ? latestOnceRun.status === 'succeeded' ? { color: 'success', label: '已完成' }
      : latestOnceRun.status === 'failed' ? { color: 'error', label: '执行失败' }
        : latestOnceRun.status === 'unknown' ? { color: 'warning', label: '待确认' }
          : { color: 'processing', label: '执行中' }
    : { color: 'default', label: '已触发' };

  return <div style={{ height: '100%', minHeight: 0, display: 'flex', background: s.bgBase, overflow: 'hidden' }}>
    <aside style={{
      display: isMobile && mobileDetailOpen ? 'none' : 'flex',
      width: isMobile ? '100%' : 340,
      flex: isMobile ? '1 1 auto' : '0 0 340px',
      background: isMobile ? undefined : s.bgSider,
      borderInlineEnd: isMobile ? undefined : `1px solid ${s.borderSecondary}`,
      padding: space[3],
      flexDirection: 'column',
      gap: space[3],
      overflow: 'hidden',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text strong style={{ fontSize: typography.fontSize.sm }}>定时任务</Text>
        <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}>新建</Button>
      </div>
      <Select<ScheduleFilter>
        aria-label="筛选定时任务类型"
        value={scheduleFilter}
        onChange={setScheduleFilter}
        options={[
          { label: '全部', value: 'all' },
          { label: '常规定时任务', value: 'recurring' },
          { label: '一次性定时任务', value: 'once' },
        ]}
        style={{ width: '100%' }}
      />
      <div style={{ overflowY: 'auto', flex: 1 }}>
        {loading ? <div style={{ padding: space[7], textAlign: 'center' }}><Spin /></div> : visibleSchedules.length === 0
          ? <Empty description={schedules.length === 0 ? '还没有定时任务' : '暂无该类型的定时任务'} style={{ padding: space[7] }} />
          : <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>{visibleSchedules.map((item) => {
            const active = item.schedule_id === selectedId;
            const promptPreview = item.prompt?.trim() || '未配置 Prompt';
            return <Card key={item.schedule_id} size="small" onClick={() => choose(item.schedule_id)}
              className="weacon-select-card" data-active={active}
              styles={{ body: { padding: space[3] } }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: space[2] }}>
                <Text strong={active} ellipsis>{item.name}</Text>
                <div onClick={(event) => event.stopPropagation()}>
                  {item.frequency === 'once' && item.once_consumed_at ? <Tag style={{ marginInlineEnd: 0 }}>已触发</Tag> : <Switch
                    size="small"
                    checked={Boolean(item.enabled)}
                    loading={togglingId === item.schedule_id}
                    disabled={togglingId !== null && togglingId !== item.schedule_id}
                    aria-label={`${item.name}${item.enabled ? '关闭' : '启用'}`}
                    onChange={(checked) => void toggleSchedule(item, checked)}
                  />}
                </div>
              </div>
              <Text type="secondary" style={{ display: 'block', marginTop: space[2], fontSize: typography.fontSize.xs }}>{scheduleSummary(item)}</Text>
              <Tooltip title={promptPreview} placement="right">
                <Paragraph type="secondary" ellipsis={{ rows: 2 }} style={{ marginTop: space[2], marginBottom: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {promptPreview}
                </Paragraph>
              </Tooltip>
            </Card>;
          })}</Space>}
      </div>
    </aside>
    <main style={{
      display: isMobile && !mobileDetailOpen ? 'none' : 'block',
      flex: 1,
      minWidth: 0,
      overflowY: 'auto',
      padding: isMobile ? space[3] : `${space[6]}px ${space[7]}px`,
    }}>
      {isMobile ? (
        <Button
          type="text"
          icon={<ArrowLeftOutlined />}
          onClick={() => {
            setMobileDetailOpen(false);
            router.replace('/scheduled-tasks', { scroll: false });
          }}
          style={{ marginBottom: space[2] }}
        >
          返回定时任务
        </Button>
      ) : null}
      {!loading && !loadFailed && healthLoaded && !schedulerHealthy ? <Alert showIcon type="warning" message="调度服务异常" description={schedulerHealth?.last_error || '最近 90 秒没有收到 live scheduler 心跳，已启用任务可能不会按时触发。'} style={{ maxWidth: 920, margin: `0 auto ${space[4]}px` }} /> : null}
      {loading ? <div style={{ padding: space[10], textAlign: 'center' }}><Spin /></div> : !selected ? <Empty description="选择或新建一个定时任务" style={{ marginTop: space[10] }} /> : <div style={{ maxWidth: 920, margin: '0 auto' }}>
        <Form form={form} onValuesChange={() => setDirty(formSignature(form.getFieldsValue(true)) !== savedForm.current)} layout="vertical" requiredMark={false} initialValues={{ targetType: 'task', followerSsoIds: [], frequency: 'daily', weekday: 1, timeOfDay: '09:00', intervalEndMode: 'forever', prompt: '' }}>
        <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: space[3], justifyContent: 'space-between', alignItems: isMobile ? 'stretch' : 'center', marginBottom: space[5] }}>
          <div>
            <Space size={space[2]} align="center">
              <Title level={4} style={{ margin: 0 }}>{selected.name}</Title>
              {selected.frequency === 'once' && selected.once_consumed_at ? <Tag color={onceStatus.color}>{onceStatus.label}</Tag> : <Switch
                size="small"
                checked={Boolean(selected.enabled)}
                loading={togglingId === selected.schedule_id}
                disabled={saving || triggering || (togglingId !== null && togglingId !== selected.schedule_id)}
                aria-label={`${selected.name}${selected.enabled ? '关闭' : '启用'}`}
                onChange={(checked) => void toggleSchedule(selected, checked)}
              />}
            </Space>
            <div><Text type="secondary">{selected.frequency === 'once'
              ? selected.once_consumed_at
                ? `已于 ${shanghaiDateTime(selected.run_once_at)} 触发；重新选择未来时间可再次安排`
                : selected.next_run_at ? `计划于 ${shanghaiDateTime(selected.next_run_at)} 执行（Asia/Shanghai）` : '已暂停'
              : `时间均按 Asia/Shanghai 执行${selected.next_run_at ? ` · 下次 ${shanghaiDateTime(selected.next_run_at)}` : ''}`}</Text></div>
          </div>
          <Space>
            <Tooltip title={dirty ? '请先保存配置，再立即触发' : activeManualRun ? '已有未结束的手动运行，请查看执行历史' : '按已保存的配置额外执行一次，保留原定时计划'}><Button icon={<PlayCircleOutlined />} loading={triggering} disabled={saving || deleting || togglingId !== null || dirty || activeManualRun} onClick={() => void trigger()}>立即触发</Button></Tooltip>
            <Button type="primary" loading={saving} disabled={deleting || triggering || togglingId !== null} onClick={() => void save()}>Save</Button>
            <Popconfirm
              title="删除定时任务？"
              description="删除后无法恢复。"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true, loading: deleting, disabled: triggering }}
              onConfirm={() => void deleteSchedule()}
            >
              <Button danger icon={<DeleteOutlined />} loading={deleting} disabled={saving || togglingId !== null}>Delete</Button>
            </Popconfirm>
          </Space>
        </div>
          <Card title="Prompt" style={{ marginBottom: space[5], borderRadius: radius.lg }}><Form.Item name="prompt" rules={[{ required: Boolean(selected.enabled), message: '启用前请输入 Prompt' }]} style={{ marginBottom: 0 }}><Input.TextArea autoSize={{ minRows: 6, maxRows: 18 }} placeholder="输入定时触发时发送给 Agent 的内容" /></Form.Item></Card>
          <Card title="详情" style={{ marginBottom: space[5], borderRadius: radius.lg }}>
            <Form.Item name="name" label="名称" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item name="targetType" style={{ marginBottom: space[3] }}><Radio.Group optionType="button" buttonStyle="solid" options={[{ label: '指定任务', value: 'task' }, { label: '需求空间', value: 'requirement' }]} /></Form.Item>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: space[4] }}>
              <Card size="small" title="DevBox · 任务 · Agent" onClick={() => form.setFieldValue('targetType', 'task')} style={{ borderColor: targetType === 'task' ? s.controlFocusBorder : s.borderSecondary, opacity: targetType === 'task' ? 1 : 0.55 }}>
                <Form.Item name="agentId" label="运行于 DevBox" rules={[{ required: Boolean(selected.enabled) && targetType === 'task', message: '启用前请选择 DevBox' }]}><Select allowClear placeholder="选择 DevBox" options={agents.map((agent) => ({ label: agent.name || agent.hostname || agent.agent_id.slice(0, 8), value: agent.agent_id }))} onChange={() => { form.setFieldsValue({ taskId: undefined, provider: undefined }); }} /></Form.Item>
                <Form.Item name="taskId" label="任务" rules={[{ required: Boolean(selected.enabled) && targetType === 'task', message: '启用前请选择任务' }]}><Select allowClear placeholder={selectedAgentId ? '选择已有任务' : '请先选择 DevBox'} disabled={!selectedAgentId} options={taskOptions} /></Form.Item>
                <Form.Item name="provider" label="Agent" rules={[{ required: Boolean(selected.enabled) && targetType === 'task', message: '启用前请选择 Agent' }]} style={{ marginBottom: 0 }}><Select allowClear placeholder={selectedAgentId ? '选择该 DevBox 支持的 Agent' : '请先选择 DevBox'} disabled={!selectedAgentId} options={providers.filter((item) => availableProviders.includes(item.value))} /></Form.Item>
              </Card>
              <Card size="small" title="需求" onClick={() => form.setFieldsValue({ targetType: 'requirement', teamId: teamId ?? undefined })} style={{ borderColor: targetType === 'requirement' ? s.controlFocusBorder : s.borderSecondary, opacity: targetType === 'requirement' ? 1 : 0.55 }}>
                <Form.Item name="teamId" hidden><Input /></Form.Item>
                <Form.Item name="requirementId" label="需求" rules={[{ required: Boolean(selected.enabled) && targetType === 'requirement', message: '启用前请选择需求' }]} style={{ marginBottom: 0 }}><Select allowClear showSearch optionFilterProp="label" disabled={!teamId} placeholder={teamId ? '选择当前团队内的需求' : '请先切换到团队空间'} options={requirements.map((item) => ({ label: item.name, value: item.id }))} /></Form.Item>
              </Card>
            </div>
          </Card>
          <Card title="执行计划" style={{ marginBottom: space[6], borderRadius: radius.lg }}>
            <Form.Item name="frequency" label="执行方式"><Radio.Group optionType="button" buttonStyle="solid" options={[{ label: '一次', value: 'once' }, { label: '每天', value: 'daily' }, { label: '每周', value: 'weekly' }, { label: '间隔', value: 'interval' }]} /></Form.Item>
            <Form.Item name="followerSsoIds" label="关注人"><Select mode="multiple" allowClear showSearch optionFilterProp="label" placeholder={teamId ? '选择当前团队内的关注人' : '请先切换到团队空间'} disabled={!teamId} options={teamMembers.filter((user) => user.user_id !== teamSpace.user?.id && user.user_id !== teamSpace.user?.email).map((user) => ({ value: user.user_id, label: user.name || user.username || user.email || user.user_id, avatar: user.avatar }))} optionRender={(option) => <Space><Avatar size={22} src={(option.data as { avatar?: string | null }).avatar || undefined}>{String(option.label).slice(0, 1)}</Avatar><span>{option.label}</span></Space>} labelRender={(option) => { const user = teamMembers.find((item) => item.user_id === option.value); return <Space size={space[1]}><Avatar size={18} src={user?.avatar || undefined}>{String(option.label).slice(0, 1)}</Avatar><span>{option.label}</span></Space>; }} /></Form.Item>
            {frequency === 'weekly' ? <Form.Item name="weekday" label="星期" rules={[{ required: true }]}><Select options={weekdays} /></Form.Item> : null}
            {frequency === 'once' ? <Form.Item
              name="runOnceAt"
              label="执行时间（Asia/Shanghai）"
              rules={[{ required: true, message: '请选择执行时间' }]}
              getValueProps={(value?: string) => ({ value: value ? dayjs(value) : null })}
              normalize={(value: Dayjs | null) => value?.format('YYYY-MM-DD HH:mm') ?? ''}
              style={{ marginBottom: 0 }}
            >
              <DatePicker showTime={{ format: 'HH:mm', minuteStep: 1 }} format="YYYY-MM-DD HH:mm" allowClear={false} style={{ width: '100%' }} placeholder="选择未来的执行时间" disabledDate={(date) => date.endOf('day').isBefore(dayjs())} />
            </Form.Item> : frequency === 'interval' ? <>
              <Form.Item label="开始时间（Asia/Shanghai）" htmlFor="scheduled-interval-start">
                <Space.Compact block>
                  <Form.Item name="intervalStartAt" noStyle rules={[{ required: true, message: '请选择开始时间' }]}
                    getValueProps={(value?: string) => ({ value: value ? dayjs(value) : null })}
                    normalize={(value: Dayjs | null) => value?.format('YYYY-MM-DD HH:mm') ?? ''}>
                    <DatePicker id="scheduled-interval-start" showTime={{ format: 'HH:mm', minuteStep: 1 }} showNow={false}
                      format="YYYY-MM-DD HH:mm" style={{ width: '100%' }} placeholder="选择开始时间" />
                  </Form.Item>
                  <Button onClick={() => {
                    form.setFieldValue('intervalStartAt', shanghaiDateTime(new Date().toISOString()));
                    setDirty(formSignature(form.getFieldsValue(true)) !== savedForm.current);
                  }}>现在</Button>
                </Space.Compact>
              </Form.Item>
              <Form.Item name="intervalMinutes" label="间隔时间（分钟）" rules={[
                { required: true, message: '请输入间隔分钟数' },
                { type: 'integer', min: 1, max: MAX_INTERVAL_MINUTES, message: '请输入有效的正整数' },
              ]}>
                <InputNumber min={1} max={MAX_INTERVAL_MINUTES} style={{ width: '100%' }} placeholder="输入分钟数" />
              </Form.Item>
              <Form.Item name="intervalEndMode" label="终止时间" style={{ marginBottom: intervalEndMode === 'date' ? space[3] : 0 }}>
                <Radio.Group options={[{ label: '永久', value: 'forever' }, { label: '指定时间', value: 'date' }]} />
              </Form.Item>
              {intervalEndMode === 'date' ? <Form.Item name="intervalEndAt" dependencies={['intervalStartAt']}
                rules={[{ required: true, message: '请选择终止时间' }, ({ getFieldValue }) => ({
                  validator: (_, value?: string) => !value || !getFieldValue('intervalStartAt') || value >= getFieldValue('intervalStartAt')
                    ? Promise.resolve() : Promise.reject(new Error('终止时间不能早于开始时间')),
                })]}
                getValueProps={(value?: string) => ({ value: value ? dayjs(value) : null })}
                normalize={(value: Dayjs | null) => value?.format('YYYY-MM-DD HH:mm') ?? ''} style={{ marginBottom: 0 }}>
                <DatePicker aria-label="终止时间（Asia/Shanghai）" showTime={{ format: 'HH:mm', minuteStep: 1 }} showNow={false}
                  format="YYYY-MM-DD HH:mm" style={{ width: '100%' }} placeholder="选择终止时间（Asia/Shanghai）" />
              </Form.Item> : null}
            </> : <Form.Item
              name="timeOfDay"
              label="时间（24 小时制）"
              rules={[{ required: true }]}
              getValueProps={(value?: string) => ({ value: value ? dayjs(`2000-01-01T${value}:00`) : null })}
              normalize={(value: Dayjs | null) => value?.format('HH:mm') ?? ''}
              style={{ marginBottom: 0 }}
            >
              <TimePicker format="HH:mm" minuteStep={1} allowClear={false} style={{ width: '100%' }} placeholder="选择触发时间" />
            </Form.Item>}
          </Card>
        </Form>
        <section><Title level={5}>执行历史</Title>{runs.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无执行记录" /> : <Space direction="vertical" size={0} style={{ width: '100%' }}>{runs.map((run) => <button key={run.run_id} type="button" disabled={!run.chat_created || !run.chat_id || !run.task_id} onClick={() => router.push(`/tasks?task=${encodeURIComponent(run.task_id!)}&chat=${encodeURIComponent(run.chat_id!)}`)} style={{ width: '100%', border: 0, borderBottom: `1px solid ${s.borderSecondary}`, background: 'transparent', padding: `${space[3]}px 0`, textAlign: 'left', cursor: run.chat_created && run.chat_id ? 'pointer' : 'default', color: s.textPrimary, display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: space[1], alignItems: isMobile ? 'flex-start' : 'center', justifyContent: 'space-between' }}>
          <Space><ClockCircleOutlined style={{ color: run.status === 'failed' ? s.colorError : run.status === 'succeeded' ? s.colorSuccess : run.status === 'unknown' ? s.colorWarningFill : s.colorRunning }} /><span>{selected.name}</span><Tag>{run.trigger_source === 'manual' ? '手动触发' : '定时触发'}</Tag><Text type="secondary">{{ queued: '等待派发', preparing: '正在准备', dispatching: '正在派发', running: '执行中', succeeded: '执行成功', failed: run.error || '执行失败', unknown: run.error || '派发结果待确认' }[run.status]}</Text></Space><Text type="secondary">{new Date(run.scheduled_for).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}</Text>
        </button>)}</Space>}</section>
      </div>}
    </main>
    <Modal title="新建定时任务" open={modalOpen} okText="新建" confirmLoading={creating} okButtonProps={{ disabled: !newName.trim() }} onOk={() => void create()} onCancel={() => setModalOpen(false)} destroyOnClose>
      <Form layout="vertical"><Form.Item label="定时任务 name" required style={{ marginBottom: 0 }}><Input autoFocus value={newName} maxLength={255} placeholder="例如：每日代码巡检" onChange={(event) => setNewName(event.target.value)} onPressEnter={() => void create()} /></Form.Item></Form>
    </Modal>
  </div>;
}
