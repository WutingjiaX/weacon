'use client';

import { Button, Card, Form, Input, Select, Switch, Typography, type FormInstance } from 'antd';
import { space, typography } from '@/theme/tokens';
import type { Provider, WorktreeWelcomeAction } from './userBotTypes';
import { UserBotCardActionEditor } from './UserBotCardActionEditor';

const { Paragraph, Text } = Typography;

interface Agent { agent_id: string; name: string | null; hostname: string | null; default_ai_agent_provider?: string | null }
export interface BotTargetValues { enabled: boolean; agentId: string; taskId: string; provider: Provider }

export function BotPrivateChatConfigCard(props: {
  form: FormInstance<BotTargetValues>;
  agents: Agent[];
  selectedAgentId?: string;
  taskOptions: Array<{ label: string; value: string }>;
  providerOptions: Array<{ value: Provider; label: string }>;
  availableProviders: Provider[];
  saving: boolean;
  disabled: boolean;
  onSave: () => void;
  onDirty?: () => void;
}) {
  return <Card title="Bot 私聊目标" extra={<Button type="primary" loading={props.saving} disabled={props.disabled} onClick={props.onSave}>保存</Button>} style={{ marginTop: space[4] }}>
    <Form form={props.form} layout="vertical" requiredMark={false} disabled={props.disabled} onValuesChange={props.onDirty}>
      <Form.Item name="enabled" label="启用 Bot 私聊" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="agentId" label="运行于 DevBox" rules={[{ required: true, message: '请选择 DevBox' }]}>
        <Select placeholder="选择 DevBox" options={props.agents.map((agent) => ({ label: agent.name || agent.hostname || agent.agent_id.slice(0, 8), value: agent.agent_id }))} onChange={(agentId) => {
          const agent = props.agents.find((item) => item.agent_id === agentId);
          const provider = props.providerOptions.some((item) => item.value === agent?.default_ai_agent_provider) ? agent?.default_ai_agent_provider as Provider : undefined;
          props.form.setFieldsValue({ taskId: undefined, provider });
        }} />
      </Form.Item>
      <Form.Item name="taskId" label="Task" rules={[{ required: true, message: '请选择 Task' }]}>
        <Select disabled={props.disabled || !props.selectedAgentId} placeholder={props.selectedAgentId ? '选择该 DevBox 下的 Task' : '请先选择 DevBox'} options={props.taskOptions} />
      </Form.Item>
      <Form.Item name="provider" label="AI Agent" rules={[{ required: true, message: '请选择 AI Agent' }]}>
        <Select disabled={props.disabled || !props.selectedAgentId} placeholder={props.selectedAgentId ? '选择该 DevBox 支持的 Agent' : '请先选择 DevBox'} options={props.providerOptions.filter((option) => props.availableProviders.includes(option.value))} />
      </Form.Item>
    </Form>
  </Card>;
}

export function BotHelpConfigCard(props: {
  value: string;
  actions: WorktreeWelcomeAction[];
  saving: boolean;
  disabled: boolean;
  onValueChange: (value: string) => void;
  onActionsChange: (value: WorktreeWelcomeAction[]) => void;
  onSave: () => void;
}) {
  return <Card title="/help 文案" extra={<Button type="primary" loading={props.saving} disabled={props.disabled} onClick={props.onSave}>保存</Button>} style={{ marginTop: space[4] }}>
    <Input.TextArea value={props.value} disabled={props.disabled} onChange={(event) => props.onValueChange(event.target.value)} placeholder="输入后会显示在群聊和私聊 /help 命令列表上方" autoSize={{ minRows: 4, maxRows: 12 }} maxLength={16_000} showCount />
    <div style={{ marginTop: space[4] }}>
      <Text strong>操作按钮</Text>
      <Paragraph type="secondary" style={{ marginTop: space[1] }}>支持新建对话、打开 URL 和调用 Webhook，群聊中与 @ Bot 使用相同权限。</Paragraph>
      <UserBotCardActionEditor value={props.actions} onChange={props.onActionsChange} disabled={props.disabled} />
    </div>
  </Card>;
}

export function BotDetail({ label, value, copyable = false }: { label: string; value: string; copyable?: boolean }) {
  return <div><Text type="secondary" style={{ display: 'block', marginBottom: space[1], fontSize: typography.fontSize.xs }}>{label}</Text><Text code copyable={copyable ? { text: value } : false}>{value}</Text></div>;
}

export function BotConnectionState({ status, compact = false }: { status: string; compact?: boolean }) {
  const labels: Record<string, string> = { connected: '已连接', connecting: '连接中', reconnecting: '重连中', disconnected: '未连接', configuration_error: '配置错误' };
  const color = status === 'connected' ? 'success' : status === 'connecting' || status === 'reconnecting' ? 'warning' : 'danger';
  return <Text type={color} style={{ fontSize: compact ? typography.fontSize.xs : undefined, whiteSpace: 'nowrap' }}>{labels[status] || status}</Text>;
}

export function canReconnectBot(status: string): boolean {
  return status === 'disconnected' || status === 'reconnecting' || status === 'configuration_error';
}
