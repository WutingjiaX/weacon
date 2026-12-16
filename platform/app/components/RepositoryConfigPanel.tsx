'use client';

import { useMemo, useState } from 'react';
import {
  DeleteOutlined,
  EditOutlined,
  HolderOutlined,
  PlusOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import {
  Button,
  Card,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tabs,
  theme as antdTheme,
  Typography,
} from 'antd';
import type {
  RepositoryAutomationAssociation,
  RepositoryAutomationStep,
  RepositoryScriptAssociation,
  TeamRepository,
} from '@/module/team-repositories';
import type { TeamScript } from '@/module/team-scripts';
import { space, typography } from '@/theme/tokens';

const { Paragraph, Text } = Typography;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

interface ScriptFormValue extends Omit<RepositoryScriptAssociation, 'env' | 'entry'> {
  env: Array<{ key: string; value: string }>;
}

interface AutomationFormValue extends RepositoryAutomationAssociation {}

interface Props {
  repository: TeamRepository;
  scripts: TeamScript[];
  readOnly: boolean;
  saving: boolean;
  onSave: (repository: TeamRepository) => Promise<void>;
}

function slug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

function nextSequentialId(prefix: string, existingIds: Iterable<string>): string {
  const existing = new Set(existingIds);
  let sequence = 1;
  while (existing.has(`${prefix}-${sequence}`)) sequence += 1;
  return `${prefix}-${sequence}`;
}

function uniqueScriptId(name: string, scriptId: number, existingIds: Iterable<string>): string {
  const existing = new Set(existingIds);
  const base = slug(name) || `script-${scriptId}`;
  if (!existing.has(base)) return base;
  let sequence = 2;
  while (true) {
    const suffix = `-${sequence}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!existing.has(candidate)) return candidate;
    sequence += 1;
  }
}

function scriptFormValue(value: RepositoryScriptAssociation): ScriptFormValue {
  const { entry: _entry, ...rest } = value;
  return { ...rest, env: Object.entries(value.env).map(([key, envValue]) => ({ key, value: envValue })) };
}

function scriptAssociation(value: ScriptFormValue): RepositoryScriptAssociation {
  return {
    ...value,
    entry: `team-script-${value.scriptId}.sh`,
    description: value.description?.trim() || undefined,
    args: value.args ?? [],
    env: Object.fromEntries((value.env ?? []).map((item) => [item.key, item.value])),
    restart: 'never',
  };
}

export function RepositoryConfigPanel({ repository, scripts, readOnly, saving, onSave }: Props) {
  const { token: antdToken } = antdTheme.useToken();
  const [scriptOpen, setScriptOpen] = useState(false);
  const [automationOpen, setAutomationOpen] = useState(false);
  const [editingScript, setEditingScript] = useState<number | null>(null);
  const [editingAutomation, setEditingAutomation] = useState<number | null>(null);
  const [draggingAutomation, setDraggingAutomation] = useState<number | null>(null);
  const [dragOverAutomation, setDragOverAutomation] = useState<number | null>(null);
  const [scriptForm] = Form.useForm<ScriptFormValue>();
  const [automationForm] = Form.useForm<AutomationFormValue>();
  const scriptOptions = useMemo(
    () => scripts.map((script) => ({ value: script.id, label: script.name })),
    [scripts],
  );

  const persistScripts = async (next: RepositoryScriptAssociation[]) => {
    await onSave({
      ...repository,
      script_config: { version: 1, scripts: next },
    });
  };

  const persistAutomations = async (next: RepositoryAutomationAssociation[]) => {
    await onSave({
      ...repository,
      automation_config: { version: 1, automations: next },
    });
  };

  const openScript = (index?: number) => {
    const association = index == null ? null : repository.script_config.scripts[index];
    setEditingScript(index ?? null);
    scriptForm.setFieldsValue(association ? scriptFormValue(association) : {
      scriptId: undefined as unknown as number,
      id: '',
      name: '',
      description: '',
      cwd: '.',
      args: [],
      env: [],
      restart: 'never',
      stopTimeoutSeconds: 10,
    });
    setScriptOpen(true);
  };

  const saveScript = async () => {
    let value: ScriptFormValue;
    try {
      value = await scriptForm.validateFields();
    } catch {
      return;
    }
    const next = [...repository.script_config.scripts];
    const association = scriptAssociation(value);
    if (editingScript == null) next.push(association);
    else next[editingScript] = association;
    await persistScripts(next);
    setScriptOpen(false);
  };

  const selectTeamScript = (scriptId: number) => {
    const selected = scripts.find((script) => script.id === scriptId);
    if (!selected) return;
    const id = uniqueScriptId(
      selected.name,
      selected.id,
      repository.script_config.scripts
        .filter((_, index) => index !== editingScript)
        .map((script) => script.id),
    );
    scriptForm.setFieldsValue({
      scriptId,
      id,
      name: selected.name,
      description: selected.description ?? '',
    });
  };

  const openAutomation = (index?: number) => {
    const association = index == null ? null : repository.automation_config.automations[index];
    setEditingAutomation(index ?? null);
    automationForm.setFieldsValue(association ?? {
      id: nextSequentialId(
        'automation',
        repository.automation_config.automations.map((automation) => automation.id),
      ),
      trigger: 'task.after_worktree_created',
      steps: [],
    });
    setAutomationOpen(true);
  };

  const saveAutomation = async () => {
    let value: AutomationFormValue;
    try {
      value = await automationForm.validateFields();
    } catch {
      return;
    }
    const next = [...repository.automation_config.automations];
    const association = {
      ...value,
      trigger: 'task.after_worktree_created' as const,
      steps: value.steps ?? [],
    };
    if (editingAutomation == null) next.push(association);
    else next[editingAutomation] = association;
    await persistAutomations(next);
    setAutomationOpen(false);
  };

  const moveAutomation = async (targetIndex: number) => {
    if (draggingAutomation == null || draggingAutomation === targetIndex) return;
    const next = [...repository.automation_config.automations];
    const [moved] = next.splice(draggingAutomation, 1);
    next.splice(targetIndex, 0, moved);
    setDraggingAutomation(null);
    setDragOverAutomation(null);
    await persistAutomations(next);
  };

  const scriptItems = repository.script_config.scripts.map((association, index) => (
    <Card
      key={`${association.id}-${index}`}
      size="small"
      title={association.name}
      extra={!readOnly ? (
        <Space size={space[1]}>
          <Button type="text" size="small" icon={<EditOutlined />} onClick={() => openScript(index)} />
          <Popconfirm
            title="确定移除这个 Script 关联吗？"
            onConfirm={() => void persistScripts(repository.script_config.scripts.filter((_, item) => item !== index))}
          >
            <Button danger type="text" size="small" icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ) : null}
    >
      <Space direction="vertical" size={space[1]}>
        <Text code>{association.id}</Text>
        <Text type="secondary">
          工作目录 {association.cwd} · 停止超时 {association.stopTimeoutSeconds}s
        </Text>
      </Space>
    </Card>
  ));

  const automationItems = repository.automation_config.automations.map((automation, index) => (
    <Card
      key={`${automation.id}-${index}`}
      size="small"
      title={(
        <Space size={space[1]}>
          {!readOnly ? (
            <span
              draggable={!saving}
              role="button"
              aria-label={`拖拽调整 ${automation.id} 的执行顺序`}
              title="拖拽调整执行顺序"
              style={{
                alignItems: 'center',
                color: antdToken.colorTextTertiary,
                cursor: saving ? 'not-allowed' : 'grab',
                display: 'inline-flex',
              }}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', automation.id);
                setDraggingAutomation(index);
              }}
              onDragEnd={() => {
                setDraggingAutomation(null);
                setDragOverAutomation(null);
              }}
            >
              <HolderOutlined />
            </span>
          ) : null}
          <span>{automation.id}</span>
        </Space>
      )}
      style={{
        borderColor: dragOverAutomation === index ? antdToken.colorPrimary : undefined,
        opacity: draggingAutomation === index ? 0.55 : 1,
      }}
      onDragEnter={() => {
        if (draggingAutomation != null && draggingAutomation !== index) setDragOverAutomation(index);
      }}
      onDragOver={(event) => {
        if (draggingAutomation == null || draggingAutomation === index) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
      }}
      onDrop={(event) => {
        event.preventDefault();
        void moveAutomation(index);
      }}
      extra={!readOnly ? (
        <Space size={space[1]}>
          <Button type="text" size="small" icon={<EditOutlined />} onClick={() => openAutomation(index)} />
          <Popconfirm
            title="确定移除这个 Automation 关联吗？"
            onConfirm={() => void persistAutomations(
              repository.automation_config.automations.filter((_, item) => item !== index),
            )}
          >
            <Button danger type="text" size="small" icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ) : null}
    >
      <Paragraph type="secondary" style={{ margin: 0 }}>
        task.after_worktree_created · {automation.steps.length} 个步骤
      </Paragraph>
      {automation.steps.map((step) => (
        <Text key={step.id} style={{ display: 'block', marginTop: space[1] }}>
          {step.name} · {step.blocking ? '阻塞' : '非阻塞'} · {step.timeoutSeconds}s
        </Text>
      ))}
    </Card>
  ));

  return (
    <>
      <div style={{ padding: space[5], height: '100%', overflowY: 'auto' }}>
        <Text strong style={{ display: 'block', fontSize: typography.fontSize.md }}>关联配置</Text>
        <Text type="secondary" copyable={{ text: repository.git_path }}>{repository.git_path}</Text>
        <Tabs
          style={{ marginTop: space[3] }}
          items={[
            {
              key: 'scripts',
              label: `Script 关联 (${repository.script_config.scripts.length})`,
              children: (
                <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
                  <Paragraph type="secondary" style={{ margin: 0 }}>
                    将团队脚本关联到该仓库。创建任务时会保存脚本快照，之后可在任务页面按配置的工作目录、启动参数和环境变量手动启动、停止或重启进程，并查看运行状态与日志；脚本进程独立于对话持续运行。
                  </Paragraph>
                  {!readOnly ? (
                    <Button
                      icon={<PlusOutlined />}
                      disabled={!scripts.length}
                      loading={saving}
                      onClick={() => openScript()}
                    >
                      添加 Script 关联
                    </Button>
                  ) : null}
                  {!scripts.length ? (
                    <Empty description="请先在「脚本管理」中创建团队脚本" />
                  ) : scriptItems.length ? scriptItems : <Empty description="尚未关联 Script" />}
                </Space>
              ),
            },
            {
              key: 'automations',
              label: `Automation 关联 (${repository.automation_config.automations.length})`,
              children: (
                <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
                  <Paragraph type="secondary" style={{ margin: 0 }}>
                    配置任务环境的自动初始化流程。Task worktree 创建完成后，系统会按当前排列顺序执行各 Automation
                    及其中的脚本步骤；阻塞步骤完成前不能发送首次对话，非阻塞步骤则在后台继续执行，并可在任务页面查看进度、失败原因或重试。
                  </Paragraph>
                  {!readOnly ? (
                    <Button
                      icon={<PlusOutlined />}
                      disabled={!scripts.length}
                      loading={saving}
                      onClick={() => openAutomation()}
                    >
                      添加 Automation
                    </Button>
                  ) : null}
                  {!scripts.length ? (
                    <Empty description="请先在「脚本管理」中创建团队脚本" />
                  ) : automationItems.length ? automationItems : <Empty description="尚未关联 Automation" />}
                </Space>
              ),
            },
          ]}
        />
      </div>

      <Modal
        open={scriptOpen}
        title={editingScript == null ? '添加 Script 关联' : '编辑 Script 关联'}
        width={680}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        okButtonProps={{ icon: <SaveOutlined /> }}
        onOk={() => void saveScript()}
        onCancel={() => setScriptOpen(false)}
        destroyOnClose
      >
        <Form form={scriptForm} layout="vertical" requiredMark="optional">
          <Form.Item name="id" hidden><Input /></Form.Item>
          <Form.Item name="name" hidden><Input /></Form.Item>
          <Form.Item name="scriptId" label="团队脚本" rules={[{ required: true, message: '请选择团队脚本' }]}>
            <Select options={scriptOptions} placeholder="选择脚本" onChange={selectTeamScript} />
          </Form.Item>
          <Form.Item name="description" label="描述" rules={[{ max: 512 }]}><Input /></Form.Item>
          <Form.Item
            name="cwd"
            label="工作目录"
            tooltip="脚本进程的启动目录，相对于该任务的 Repo worktree；脚本正文始终来自创建任务时保存的快照。"
            rules={[{ required: true }]}
          >
            <Input placeholder="." />
          </Form.Item>
          <Form.List name="args">
            {(fields, { add, remove }) => (
              <Form.Item label="启动参数">
                <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>
                  {fields.map((field) => (
                    <Space key={field.key} style={{ width: '100%' }}>
                      <Form.Item {...field} noStyle><Input placeholder="单个 argv 参数" /></Form.Item>
                      <Button danger type="text" icon={<DeleteOutlined />} onClick={() => remove(field.name)} />
                    </Space>
                  ))}
                  <Button type="dashed" onClick={() => add()} icon={<PlusOutlined />}>添加参数</Button>
                </Space>
              </Form.Item>
            )}
          </Form.List>
          <Form.List name="env">
            {(fields, { add, remove }) => (
              <Form.Item label="环境变量（非敏感）">
                <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>
                  {fields.map((field) => (
                    <Space key={field.key}>
                      <Form.Item name={[field.name, 'key']} noStyle rules={[
                        { required: true },
                        { pattern: /^[A-Za-z_][A-Za-z0-9_]*$/, message: '变量名无效' },
                      ]}><Input placeholder="KEY" /></Form.Item>
                      <Form.Item name={[field.name, 'value']} noStyle rules={[{ required: true }]}>
                        <Input placeholder="value" />
                      </Form.Item>
                      <Button danger type="text" icon={<DeleteOutlined />} onClick={() => remove(field.name)} />
                    </Space>
                  ))}
                  <Button type="dashed" onClick={() => add({ key: '', value: '' })} icon={<PlusOutlined />}>
                    添加环境变量
                  </Button>
                </Space>
              </Form.Item>
            )}
          </Form.List>
          <Space align="start" size={space[3]}>
            <Form.Item name="restart" label="重启策略"><Select options={[{ value: 'never', label: '不自动重启' }]} /></Form.Item>
            <Form.Item
              name="stopTimeoutSeconds"
              label="停止超时（秒）"
              rules={[{ required: true }]}
            >
              <InputNumber min={1} max={60} precision={0} />
            </Form.Item>
          </Space>
        </Form>
      </Modal>

      <Modal
        open={automationOpen}
        title={editingAutomation == null ? '添加 Automation' : '编辑 Automation'}
        width={760}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        onOk={() => void saveAutomation()}
        onCancel={() => setAutomationOpen(false)}
        destroyOnClose
      >
        <Form form={automationForm} layout="vertical" requiredMark="optional">
          <Space align="start" size={space[3]}>
            <Form.Item name="id" label="Automation ID" rules={[
              { required: true },
              { pattern: ID_PATTERN, message: '仅支持字母、数字、点、下划线和短横线，最多 64 字符' },
            ]}>
              <Input />
            </Form.Item>
            <Form.Item name="trigger" label="触发时机">
              <Select
                style={{ width: 260 }}
                options={[{ value: 'task.after_worktree_created', label: 'Task worktree 创建后' }]}
              />
            </Form.Item>
          </Space>
          <Form.List name="steps">
            {(fields, { add, remove }) => (
              <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
                {fields.map((field, index) => (
                  <Card
                    key={field.key}
                    size="small"
                    title={`步骤 ${index + 1}`}
                    extra={<Button danger type="text" icon={<DeleteOutlined />} onClick={() => remove(field.name)} />}
                  >
                    <Form.Item name={[field.name, 'id']} hidden><Input /></Form.Item>
                    <Form.Item name={[field.name, 'name']} label="步骤名称" rules={[{ required: true }, { max: 128 }]}>
                      <Input />
                    </Form.Item>
                    <Space align="start" size={space[3]} style={{ width: '100%' }}>
                      <Form.Item name={[field.name, 'scriptId']} label="执行脚本" rules={[{ required: true }]} style={{ flex: 1 }}>
                        <Select options={scriptOptions} placeholder="选择团队脚本" />
                      </Form.Item>
                      <Form.Item name={[field.name, 'cwd']} label="工作目录" rules={[{ required: true }]} style={{ flex: 1 }}>
                        <Input placeholder="." />
                      </Form.Item>
                    </Space>
                    <Space align="start" size={space[5]}>
                      <Form.Item
                        name={[field.name, 'blocking']}
                        label="完成前阻止对话"
                        tooltip="阻塞步骤会优先执行；该步骤完成前，无法发送任务的首次对话。"
                        valuePropName="checked"
                      >
                        <Switch />
                      </Form.Item>
                      <Form.Item name={[field.name, 'timeoutSeconds']} label="超时（秒）" rules={[{ required: true }]}>
                        <InputNumber min={1} max={7200} precision={0} />
                      </Form.Item>
                    </Space>
                  </Card>
                ))}
                <Button
                  type="dashed"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    const steps = automationForm.getFieldValue('steps') ?? [];
                    add({
                      id: nextSequentialId(
                        'step',
                        steps.map((step: RepositoryAutomationStep | undefined) => step?.id).filter(Boolean),
                      ),
                      name: '',
                      scriptId: undefined,
                      cwd: '.',
                      blocking: true,
                      timeoutSeconds: 300,
                    });
                  }}
                >
                  添加步骤
                </Button>
              </Space>
            )}
          </Form.List>
        </Form>
      </Modal>
    </>
  );
}
