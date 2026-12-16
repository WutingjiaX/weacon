'use client';

import { useEffect, useState } from 'react';
import { DesktopOutlined, LockOutlined, PlusOutlined } from '@ant-design/icons';
import {
  Alert, App, Button, Card, Descriptions, Empty, Flex, Form, Modal, Popconfirm, Select, Skeleton, Table, Tag,
  Tooltip, Typography,
} from 'antd';
import type {
  DigitalEmployeeAgentShares, SharedDigitalEmployeeAgent, DevboxOption, OrchestratorConfig, OrchestratorInput, SharedDevbox, TaskOption, TeamAgentOption,
  TeamDigitalEmployeeConfig,
} from '@/module/team-digital-employees/types';
import { CHAT_PROVIDERS, providerLabel } from '@/module/tasks/providers';
import { space } from '@/theme/tokens';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { useRouter } from 'next/navigation';
import { teamApi } from './lib/teamApi';
import { useIsMobile } from './lib/useIsMobile';
import OrchestratorDispatchAccessModal from './components/OrchestratorDispatchAccessModal';
import styles from './team-digital-employees-view.module.css';

const { Text, Title } = Typography;
const providers = CHAT_PROVIDERS.map((value) => ({ value, label: providerLabel(value) }));

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '请求失败，请稍后重试';
}

function DevboxStatus({ status }: { status: DevboxOption['status'] }) {
  const online = status === 'online';
  return (
    <Flex gap={space[2]} align="center" className={styles.status} data-online={online}>
      <span className="weacon-status-dot" aria-hidden />
      {online ? '在线' : '离线'}
    </Flex>
  );
}

function devboxOptions(devboxes: DevboxOption[]) {
  return devboxes.map(({ id, name }) => ({ value: id, label: name }));
}

function OrchestratorReadOnly({ config }: { config: OrchestratorConfig | null }) {
  if (!config) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="团队尚未配置 Orchestrator" />;
  return (
    <Descriptions column={{ xs: 1, sm: 2 }} layout="vertical" size="small" items={[
      { key: 'devbox', label: '开发机（DevBox）', children: config.devbox?.name ?? '开发机已不可用' },
      { key: 'task', label: '快捷建聊 Task', children: config.task?.name ?? (config.provider ? 'Task 已不可用' : '未配置') },
      ...(config.provider ? [
        { key: 'provider', label: 'AI Agent 类型', children: providerLabel(config.provider) },
        { key: 'teamAgent', label: '团队 Agent', children: config.teamAgent?.name ?? '团队 Agent 已不可用' },
      ] : []),
      ...(config.enabled === undefined ? [] : [{ key: 'enabled', label: '开发机派单权限', children: config.enabled ? '已启用' : '已停用' }]),
    ]} />
  );
}

type TaskOptionsState = { devboxId: string; tasks: TaskOption[]; error?: string };

function OrchestratorForm({ teamId, initialConfig, ownDevboxes, teamAgents, orchestratorAvailable }: {
  teamId: number;
  initialConfig: OrchestratorConfig | null;
  ownDevboxes: DevboxOption[];
  teamAgents: TeamAgentOption[];
  orchestratorAvailable?: boolean;
}) {
  const { message } = App.useApp();
  const router = useRouter();
  const [form] = Form.useForm<OrchestratorInput>();
  const [config, setConfig] = useState(initialConfig);
  const [saving, setSaving] = useState(false);
  const [launchRequestId, setLaunchRequestId] = useState<string>();
  const [runningOperation, setRunningOperation] = useState<'launch' | 'remove'>();
  const [taskOptions, setTaskOptions] = useState<TaskOptionsState>();
  const [attempt, setAttempt] = useState(0);
  const selectedDevboxId = Form.useWatch('devboxId', form);
  const selectedTaskId = Form.useWatch('taskId', form);
  const ownDevboxId = ownDevboxes.find(({ id }) => id === selectedDevboxId)?.id;
  const loadedTasks = taskOptions?.devboxId === ownDevboxId ? taskOptions : undefined;
  const tasks = loadedTasks?.tasks ?? [];

  useEffect(() => {
    if (!ownDevboxId) return;
    const controller = new AbortController();
    teamApi.listOrchestratorTasks(teamId, ownDevboxId, controller.signal).then(
      (items) => {
        if (!controller.signal.aborted) setTaskOptions({ devboxId: ownDevboxId, tasks: items });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setTaskOptions({ devboxId: ownDevboxId, tasks: [], error: errorMessage(error) });
        }
      },
    );
    return () => controller.abort();
  }, [teamId, ownDevboxId, attempt]);

  async function save(values: OrchestratorInput) {
    if (saving || values.devboxId !== ownDevboxId || (values.taskId && !tasks.some(({ id }) => id === values.taskId))) return;
    setSaving(true);
    try {
      const input = values.taskId ? values : { devboxId: values.devboxId };
      setConfig(await teamApi.saveOrchestrator(teamId, input));
      setLaunchRequestId(undefined);
      message.success('Orchestrator 配置已保存');
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  async function runOperation(operation: 'launch' | 'remove') {
    setRunningOperation(operation);
    try {
      if (operation === 'remove') {
        await teamApi.removeOrchestrator(teamId);
        setConfig(null);
        form.setFieldsValue({ devboxId: undefined, taskId: undefined, provider: undefined, teamAgentId: undefined });
        setLaunchRequestId(undefined);
        message.success('Orchestrator 配置已移除');
      } else {
        const requestId = launchRequestId ?? crypto.randomUUID();
        setLaunchRequestId(requestId);
        const { taskId, chatId } = await teamApi.launchOrchestrator(teamId, requestId);
        setLaunchRequestId(undefined);
        router.push(`/tasks?${new URLSearchParams({ task: taskId, chat: chatId })}`);
      }
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setRunningOperation(undefined);
    }
  }

  const taskLoading = Boolean(ownDevboxId && !loadedTasks);
  const selectedByAnotherAdmin = Boolean(selectedDevboxId && !ownDevboxId);

  return (
    <Form
      form={form}
      layout="vertical"
      disabled={saving || Boolean(runningOperation)}
      initialValues={{
        devboxId: initialConfig?.devbox?.id, taskId: initialConfig?.task?.id,
        provider: initialConfig?.provider ?? undefined, teamAgentId: initialConfig?.teamAgent?.id,
      }}
      onFinish={save}
    >
      <div className={styles.formGrid}>
        <Form.Item name="devboxId" label="开发机（DevBox）" rules={[{ required: true, message: '请选择开发机' }]}
          extra={selectedByAnotherAdmin ? '请选择一台你自己的开发机来更新配置' : orchestratorAvailable
            ? '保存后，机主可从本机终端派单，符合权限的托管对话也可派单。'
            : '当前环境暂不支持开发机派单。'}>
          <Select
            showSearch={{ optionFilterProp: 'label' }}
            options={devboxOptions(ownDevboxes)}
            placeholder={config && !config.devbox ? '原开发机已不可用，请重新选择' : '请选择开发机'}
            notFoundContent={ownDevboxes.length ? undefined : '你还没有个人开发机'}
            labelRender={({ value, label }) => config?.devbox?.id === value ? config.devbox.name : label}
            onChange={() => {
              form.setFieldValue('taskId', undefined);
              setTaskOptions(undefined);
            }}
          />
        </Form.Item>
        <Form.Item name="taskId" label="快捷建聊 Task（选填）"
          extra={loadedTasks?.error
            ? <Button type="link" size="small" onClick={() => { setTaskOptions(undefined); setAttempt((value) => value + 1); }}>任务加载失败，重试</Button>
            : '「新建 Orchestrator 对话」会在此 Task 下建聊。'}>
          <Select
            allowClear
            showSearch={{ optionFilterProp: 'label' }}
            disabled={!ownDevboxId || taskLoading || Boolean(loadedTasks?.error)}
            loading={taskLoading}
            options={tasks.map(({ id, name }) => ({ value: id, label: name }))}
            placeholder={ownDevboxId ? '请选择 Task' : '请先选择自己的开发机'}
            notFoundContent={tasks.length ? undefined : '这台开发机暂无未归档 Task'}
            labelRender={({ value, label }) => config?.task?.id === value ? config.task.name : label}
          />
        </Form.Item>
        {selectedTaskId && <>
          <Form.Item name="provider" label="AI Agent 类型" rules={[{ required: true, message: '请选择 AI Agent 类型' }]}>
            <Select options={providers} placeholder="请选择 AI Agent 类型" />
          </Form.Item>
          <Form.Item name="teamAgentId" label="团队 Agent" rules={[{ required: true, message: '请选择团队 Agent' }]}
            extra="仅用于快捷建聊，不影响可派单的 Agent 范围。">
            <Select
              showSearch={{ optionFilterProp: 'label' }}
              options={teamAgents.map(({ id, name }) => ({ value: id, label: name }))}
              placeholder={config && !config.teamAgent ? '原团队 Agent 已不可用，请重新选择' : '请选择团队 Agent'}
              notFoundContent={teamAgents.length ? undefined : '当前团队暂无 Agent'}
            />
          </Form.Item>
        </>}
      </div>
      {orchestratorAvailable && config?.enabled === false && <Text type="secondary">原配置已停用，保存后将启用开发机派单。</Text>}
      <Flex justify="end" wrap gap={space[2]}>
        {config && <Popconfirm title="移除 Orchestrator 配置？" description="这将撤销该开发机的团队派单权限。"
          okText="移除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => runOperation('remove')}>
          <Button danger loading={runningOperation === 'remove'}>移除配置</Button>
        </Popconfirm>}
        {config?.enabled && config.task && ownDevboxes.some(({ id }) => id === config.devbox?.id) && <Button loading={runningOperation === 'launch'} onClick={() => { void runOperation('launch'); }}>
          新建 Orchestrator 对话
        </Button>}
        <Button type="primary" htmlType="submit" loading={saving}
          disabled={!ownDevboxId || Boolean(selectedTaskId && (!tasks.some(({ id }) => id === selectedTaskId) || !teamAgents.length))}>
          保存 Orchestrator
        </Button>
      </Flex>
    </Form>
  );
}

function SharedDevboxesCard({ teamId, ownDevboxes, initialShares, orchestratorAvailable }: {
  teamId: number;
  ownDevboxes: DevboxOption[];
  initialShares: SharedDevbox[];
  orchestratorAvailable?: boolean;
}) {
  const { message } = App.useApp();
  const [shares, setShares] = useState(initialShares);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [devboxId, setDevboxId] = useState<string>();
  const [pending, setPending] = useState<string>();
  const [accessDevice, setAccessDevice] = useState<SharedDevbox>();
  const sharedIds = new Set(shares.map(({ id }) => id));
  const eligible = ownDevboxes.filter(({ id }) => !sharedIds.has(id));

  async function changeShare(id: string, add: boolean) {
    if (pending) return;
    setPending(id);
    try {
      setShares(await (add ? teamApi.addDigitalEmployeeDevbox(teamId, id) : teamApi.removeDigitalEmployeeDevbox(teamId, id)));
      if (add) {
        setDialogOpen(false);
        setDevboxId(undefined);
      }
      message.success(add ? '开发机已添加' : '开发机已移除');
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setPending(undefined);
    }
  }

  return (
    <Card
      title={<Flex vertical gap={space[1]} className={styles.shareHeading}>
        <Title level={5}>分享给数字员工的开发机</Title>
        <Text type="secondary" className={styles.shareDescription}>所有团队成员都可以添加自己名下的开发机。</Text>
      </Flex>}
      extra={<Tooltip title={eligible.length ? undefined : '没有可添加的个人开发机'}>
        <span>
          <Button icon={<PlusOutlined />} disabled={!eligible.length || Boolean(pending)} onClick={() => setDialogOpen(true)}>
            添加我的开发机
          </Button>
        </span>
      </Tooltip>}
    >
      <Table<SharedDevbox>
        className={styles.shareTable}
        rowKey="id"
        size="middle"
        tableLayout="fixed"
        scroll={{ x: orchestratorAvailable ? 480 : 320 }}
        pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false }}
        dataSource={shares}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂未分享开发机" /> }}
        columns={[
          {
            title: '开发机', dataIndex: 'name', width: '40%',
            render: (name: string) => <Flex align="center" gap={space[2]}><DesktopOutlined /><Text strong>{name}</Text></Flex>,
          },
          {
            title: '所有者', dataIndex: 'ownerName',
            render: (name: string, item) => <Flex align="center" wrap gap={space[2]}>{name}{item.isMine && <Tag>我</Tag>}</Flex>,
          },
          { title: '状态', dataIndex: 'status', width: 64, render: (status: SharedDevbox['status']) => <DevboxStatus status={status} /> },
          {
            title: '操作', key: 'actions', width: orchestratorAvailable ? 150 : 64,
            render: (_, item) => <Flex wrap>
              {orchestratorAvailable && <Button type="text" size="small" onClick={() => setAccessDevice(item)}>派单授权</Button>}
              {item.isMine ? <Popconfirm title="移除这台开发机？" okText="移除" cancelText="取消" onConfirm={() => changeShare(item.id, false)}>
                <Button type="text" size="small" disabled={Boolean(pending)} loading={pending === item.id}>移除</Button>
              </Popconfirm>
              : !orchestratorAvailable && <Text type="secondary">—</Text>}
            </Flex>,
          },
        ]}
      />
      <Modal
        title="添加我的开发机"
        open={dialogOpen}
        okText="添加"
        cancelText="取消"
        okButtonProps={{ disabled: !devboxId }}
        confirmLoading={Boolean(pending)}
        onOk={() => { if (devboxId) void changeShare(devboxId, true); }}
        onCancel={() => {
          if (pending) return;
          setDialogOpen(false);
          setDevboxId(undefined);
        }}
      >
        <Flex vertical gap={space[2]}>
          <Text>开发机（DevBox）</Text>
          <Select
            aria-label="开发机（DevBox）"
            placeholder="请选择你自己的开发机"
            showSearch={{ optionFilterProp: 'label' }}
            options={devboxOptions(eligible)}
            value={devboxId}
            onChange={setDevboxId}
            disabled={Boolean(pending)}
          />
        </Flex>
      </Modal>
      {accessDevice && <OrchestratorDispatchAccessModal teamId={teamId} devbox={accessDevice}
        onClose={() => setAccessDevice(undefined)} />}
    </Card>
  );
}

function SharedAgentsCard({ teamId, initial }: { teamId: number; initial: DigitalEmployeeAgentShares }) {
  const { message } = App.useApp();
  const isMobile = useIsMobile();
  const [shares, setShares] = useState(initial);
  const [pending, setPending] = useState<number>();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [agentId, setAgentId] = useState<number>();

  async function changeShare(id: number, enabled: boolean) {
    if (pending !== undefined) return;
    setPending(id);
    try {
      setShares(await teamApi.setDigitalEmployeeAgentShare(teamId, id, enabled));
      setDialogOpen(false);
      setAgentId(undefined);
      message.success(enabled ? 'Agent 已分享' : 'Agent 已移除');
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setPending(undefined);
    }
  }

  const scopeLabel = (scope: 'team' | 'personal') => scope === 'team' ? '团队 Agent' : '个人 Agent';
  const options = (['team', 'personal'] as const).map((scope) => ({
    label: scopeLabel(scope),
    options: shares.options.filter((agent) => agent.scope === scope).map(({ id, name }) => ({ value: id, label: name })),
  })).filter((group) => group.options.length);

  return <Card
    title={<Flex vertical gap={space[1]} className={styles.shareHeading}>
      <Title level={5}>分享给数字员工的 Agent</Title>
      <Text type="secondary" className={styles.shareDescription}>Orchestrator 仅向已分享的 Agent 派单，每次都需机主审批。</Text>
    </Flex>}
    extra={<Tooltip title={options.length ? undefined : '没有可添加的 Agent'}>
      <span><Button icon={<PlusOutlined />} disabled={!options.length || pending !== undefined}
        onClick={() => setDialogOpen(true)}>添加 Agent</Button></span>
    </Tooltip>}
  >
    <Table<SharedDigitalEmployeeAgent> className={styles.shareTable} rowKey="id" size="middle" tableLayout="fixed"
      pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false }}
      dataSource={shares.shared}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂未分享 Agent" /> }}
      columns={[
        { title: 'Agent', key: 'name', width: isMobile ? undefined : '28%', render: (_, agent) => <Flex vertical gap={space[1]}>
          <Text strong>{agent.name}</Text>
          <Flex align="center" wrap gap={space[1]}>
            <Tag>{scopeLabel(agent.scope)}</Tag>
            {isMobile && <Text type="secondary">{agent.ownerName}</Text>}
          </Flex>
          {isMobile && agent.description && <Text type="secondary" ellipsis={{ tooltip: agent.description }}>{agent.description}</Text>}
        </Flex> },
        { title: '描述', dataIndex: 'description', hidden: isMobile, render: (description: string) =>
          <Text type="secondary" ellipsis={{ tooltip: description || false }}>{description || '暂无描述'}</Text> },
        { title: 'Agent 负责人', dataIndex: 'ownerName', hidden: isMobile, width: 128 },
        { title: '操作', key: 'actions', width: 72, render: (_, agent) => agent.canRemove
          ? <Popconfirm title={`停止分享「${agent.name}」？`} description="尚未执行的派单将失效，已运行的对话不受影响。"
            okText="移除" cancelText="取消" onConfirm={() => changeShare(agent.id, false)}>
            <Button type="text" size="small" disabled={pending !== undefined} loading={pending === agent.id}>移除</Button>
          </Popconfirm> : <Text type="secondary">—</Text> },
      ]} />
    <Modal title="添加 Agent" open={dialogOpen} okText="添加" cancelText="取消" confirmLoading={pending !== undefined}
      okButtonProps={{ disabled: !agentId }} onOk={() => { if (agentId) void changeShare(agentId, true); }}
      onCancel={() => { if (pending === undefined) { setDialogOpen(false); setAgentId(undefined); } }}>
      <Flex vertical gap={space[2]}>
        <Text type="secondary">你可以分享自己的个人 Agent。团队管理员还可以分享本团队的 Agent。</Text>
        <Select aria-label="Agent" placeholder="请选择 Agent" showSearch={{ optionFilterProp: 'label' }}
          labelRender={({ value, label }) => {
            const selected = shares.options.find(agent => agent.id === value);
            return selected ? `${selected.name} · ${scopeLabel(selected.scope)}` : label;
          }}
          options={options} value={agentId} onChange={setAgentId} disabled={pending !== undefined} />
      </Flex>
    </Modal>
  </Card>;
}

function TeamDigitalEmployeeConfigContent({ teamId }: { teamId: number }) {
  const [config, setConfig] = useState<TeamDigitalEmployeeConfig>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    teamApi.getDigitalEmployeeConfig(teamId, controller.signal).then(
      (data) => { if (!controller.signal.aborted) setConfig(data); },
      (failure: unknown) => { if (!controller.signal.aborted) setError(errorMessage(failure)); },
    );
    return () => controller.abort();
  }, [teamId, attempt]);

  if (error) {
    return <Alert type="error" showIcon title="数字员工配置加载失败" description={error}
      action={<Button size="small" onClick={() => { setError(undefined); setAttempt((value) => value + 1); }}>重试</Button>} />;
  }
  if (!config) return <Skeleton active paragraph={{ rows: 5 }} />;

  return (
    <Flex vertical gap={space[5]}>
      <Card title={<Flex align="center" wrap gap={space[3]} className={styles.heading}>
        <Title level={5}>Orchestrator 配置</Title>
        <Tag icon={<LockOutlined />}>仅团队管理员可编辑</Tag>
      </Flex>}>
        {config.canEditOrchestrator ? (
          <OrchestratorForm
            teamId={teamId}
            initialConfig={config.orchestrator}
            ownDevboxes={config.ownDevboxes}
            teamAgents={config.teamAgents}
            orchestratorAvailable={config.orchestratorAvailable}
          />
        ) : <OrchestratorReadOnly config={config.orchestrator} />}
      </Card>
      <SharedDevboxesCard teamId={teamId} ownDevboxes={config.ownDevboxes} initialShares={config.sharedDevboxes}
        orchestratorAvailable={config.orchestratorAvailable} />
      {config.agentShares && <SharedAgentsCard teamId={teamId} initial={config.agentShares} />}
    </Flex>
  );
}

export default function TeamDigitalEmployeesView() {
  useShellHeader({ title: '数字员工', fullBleed: false }, []);
  const { selectedTeam, loading } = useTeamSpace();
  if (loading) return <Skeleton active paragraph={{ rows: 5 }} />;
  if (!selectedTeam) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请先选择一个团队空间" />;
  return <TeamDigitalEmployeeConfigContent key={selectedTeam.id} teamId={selectedTeam.id} />;
}
