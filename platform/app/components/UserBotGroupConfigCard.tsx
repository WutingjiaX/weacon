'use client';

import type { TopicAutoReplyConfig } from '@/module/user-bots/topic-auto-reply';
import { Button, Card, Form, Input, Segmented, Select, Switch, Typography, type FormInstance } from 'antd';
import type { RepositoryTemplate } from '@/module/repository-templates';
import type { GroupReplyMode, Provider, UserBot, WorktreeWelcomeAction } from './userBotTypes';
import { BotSystemPromptField } from './BotSystemPromptField';
import { space } from '@/theme/tokens';
import { UserBotTopicConfig } from './UserBotTopicConfig';
import { UserBotCardActionEditor } from './UserBotCardActionEditor';

const { Paragraph, Title } = Typography;

export interface GroupChatConfigValues extends TopicAutoReplyConfig {
  replyMode: GroupReplyMode;
  allowGroupMentionsFromOthers: boolean;
  allowCrossTeamGroupMentions: boolean;
  systemPrompt: string;
  userAgentConfigId?: number;
  teamAgentConfigId?: number;
  agentId?: string;
  agentIds?: string[];
  provider?: Provider;
  repositoryTemplateId?: number;
  worktreeWelcomeText: string;
  worktreeWelcomeActions: WorktreeWelcomeAction[];
}

interface GroupConfigAgent {
  agent_id: string;
  name: string | null;
  hostname: string | null;
  default_ai_agent_provider?: string | null;
  status?: 'online' | 'offline';
}

export interface GroupUserAgentConfig {
  id: number;
  name: string;
  revision?: number;
  sourceName: string | null;
  readonly: boolean;
}

export interface GroupTeamAgentConfig {
  id: number;
  name: string;
  teamName: string;
}

export function UserBotGroupConfigCard({
  form,
  bot,
  agents,
  userAgentConfigs,
  teamAgentConfigs,
  loadingTeamAgentConfigs,
  teamAgentConfigsFailed,
  providerOptions,
  repositoryTemplates,
  teamSelected,
  saving,
  disabled = false,
  bindingOnly = false,
  onSave,
  onDirty,
}: {
  form: FormInstance<GroupChatConfigValues>;
  bot: UserBot;
  agents: GroupConfigAgent[];
  userAgentConfigs: GroupUserAgentConfig[];
  teamAgentConfigs: GroupTeamAgentConfig[];
  loadingTeamAgentConfigs: boolean;
  teamAgentConfigsFailed: boolean;
  providerOptions: Array<{ value: Provider; label: string }>;
  repositoryTemplates: RepositoryTemplate[];
  teamSelected: boolean;
  saving: boolean;
  disabled?: boolean;
  bindingOnly?: boolean;
  onSave: () => void;
  onDirty: () => void;
}) {
  const groupMentionsEnabled = Form.useWatch('allowGroupMentionsFromOthers', form) === true;
  const userAgentConfigId = Form.useWatch('userAgentConfigId', { form, preserve: true });
  const teamAgentConfigId = Form.useWatch('teamAgentConfigId', { form, preserve: true });
  const isTeamBot = bot.scope === 'team';
  const selectedAgent = teamAgentConfigId != null ? `team:${teamAgentConfigId}`
    : !isTeamBot && userAgentConfigId != null ? `personal:${userAgentConfigId}` : undefined;
  const personalOptions = isTeamBot ? [] : userAgentConfigs.map((config) => ({
    value: `personal:${config.id}`,
    label: config.readonly ? `${config.name} · 来自 ${config.sourceName ?? '其他用户'} · 软链` : config.name,
  }));
  const teamOptions = isTeamBot ? userAgentConfigs.map((config) => ({ value: `team:${config.id}`, label: config.name }))
    : teamAgentConfigs.map((config) => ({ value: `team:${config.id}`, label: `${config.name} · ${config.teamName}` }));
  const selectedOptions = teamAgentConfigId != null ? teamOptions : personalOptions;
  if (selectedAgent && !selectedOptions.some((option) => option.value === selectedAgent)) {
    const loading = teamAgentConfigId != null && loadingTeamAgentConfigs;
    selectedOptions.push({
      value: selectedAgent,
      label: loading ? '正在加载当前团队 Agent' : '当前绑定配置（已不可用，可清除或更换）',
    });
  }
  const agentOptions = isTeamBot ? teamOptions : [
    { label: '个人 Agent', options: personalOptions },
    { label: '团队 Agent', options: teamOptions },
  ].filter((group) => group.options.length > 0);
  return <Card
    title="群聊配置"
    extra={<Button type="primary" loading={saving}
      disabled={bindingOnly ? saving || teamAgentConfigId === (bot.worktreeTeamAgentConfigId ?? undefined) : disabled}
      onClick={onSave}>{bindingOnly ? '保存绑定' : '保存'}</Button>}
    style={{ marginTop: space[4] }}
  >
    <Form form={form} layout="vertical" requiredMark={false} disabled={disabled} onValuesChange={onDirty}>
      <Form.Item
        name="replyMode"
        label="回复消息方式"
        extra="仅影响保存后新发起的群聊对话；私聊和已经运行中的对话不受影响。"
      >
        <Segmented block options={[
          { label: '更新消息卡片（默认）', value: 'update_card' },
          { label: '撤回处理中卡片并发送结论', value: 'replace_with_new_card' },
        ]} />
      </Form.Item>
      <Form.Item
        name="allowGroupMentionsFromOthers"
        label="允许当前团队成员 @ Bot"
        valuePropName="checked"
        extra="默认关闭。开启后，团队成员在绑定群中 @ Bot 会在 Bot 所有者的 Task 和 DevBox 内发起只读协同对话。"
      >
        <Switch onChange={(enabled) => {
          if (!enabled) form.setFieldValue('allowCrossTeamGroupMentions', false);
        }} />
      </Form.Item>
      <Form.Item
        name="allowCrossTeamGroupMentions"
        label="允许其他团队成员 @ Bot"
        valuePropName="checked"
        extra="默认关闭。两个开关均开启时，其他 Weacon 团队的用户无需加入当前需求空间，即可在绑定群中 @ Bot 发起只读协同。新对话会使用 Bot 已绑定的 Agent。"
      >
        <Switch disabled={disabled || !groupMentionsEnabled} />
      </Form.Item>
      <UserBotTopicConfig form={form} />
      <Form.Item
        htmlFor="bot-group-agent-config"
        label={isTeamBot ? '团队 Agent 配置' : 'Agent 配置'}
        extra={isTeamBot ? '选择本团队 Agent。个人 Agent 可先快照导入团队；保存后仅新对话使用新配置。'
          : teamAgentConfigsFailed ? '部分团队 Agent 加载失败，可刷新重试。'
            : 'AGENTS.md 会作为新对话的 System Prompt，Agent 资产会在新建 Chat 时加载。'}
      >
        <Select<string | undefined>
          id="bot-group-agent-config"
          allowClear
          disabled={bindingOnly ? saving : disabled}
          loading={loadingTeamAgentConfigs}
          showSearch={{ optionFilterProp: 'label' }}
          placeholder={isTeamBot ? '选择团队 Agent 配置（可选）' : '选择个人或团队 Agent（可选）'}
          value={selectedAgent}
          options={agentOptions}
          onChange={(value) => {
            const [scope, id] = value?.split(':') ?? [];
            form.setFieldsValue({
              userAgentConfigId: scope === 'personal' ? Number(id) : undefined,
              teamAgentConfigId: scope === 'team' ? Number(id) : undefined,
            });
            onDirty();
          }}
        />
      </Form.Item>
      {isTeamBot && userAgentConfigId != null && <Paragraph type="secondary">
        当前保留历史个人 Agent #{userAgentConfigId}。可先将个人 Agent 快照导入团队后更换。
        <Button size="small" type="link" disabled={disabled} onClick={() => { form.setFieldValue('userAgentConfigId', undefined); onDirty(); }}>解除绑定</Button>
      </Paragraph>}
      <BotSystemPromptField disabled={userAgentConfigId != null || teamAgentConfigId != null} />
      <Title level={5}>worktree 初始化配置</Title>
      <Paragraph type="secondary" style={{ marginTop: 0 }}>
        群聊首次绑定需求时，Bot 使用以下默认运行环境创建 Task 和 Worktree。
        {!isTeamBot && 'Bot 会将初始化卡片私发给所有者。未设置的 DevBox 或 AI Agent 可在卡片中为本群选择。'}
      </Paragraph>
      <Form.Item name={bot.scope === 'team' ? 'agentIds' : 'agentId'} label={bot.scope === 'team' ? '共享 DevBox（按选择顺序轮询）' : 'DevBox'}>
        <Select
          mode={bot.scope === 'team' ? 'multiple' : undefined}
          allowClear
          placeholder={bot.scope === 'team' ? '选择团队共享 DevBox（至少一个）' : '选择 DevBox（可选）'}
          options={agents.map((agent) => ({ label: `${agent.name || agent.hostname || agent.agent_id.slice(0, 8)}${agent.status ? ` · ${agent.status === 'online' ? '在线' : '离线'}` : ''}`, value: agent.agent_id }))}
          onChange={(value) => {
            const agentId = Array.isArray(value) ? value[0] : value;
            const agent = agents.find((item) => item.agent_id === agentId);
            const provider = providerOptions.some((item) => item.value === agent?.default_ai_agent_provider)
              ? agent?.default_ai_agent_provider as Provider
              : undefined;
            form.setFieldValue('provider', provider);
            if (bot.scope === 'team') form.setFieldValue('agentId', agentId);
          }}
        />
      </Form.Item>
      <Form.Item name="provider" label="AI Agent">
        <Select allowClear placeholder="选择 AI Agent（可选）" options={providerOptions} />
      </Form.Item>
      <Form.Item
        name="repositoryTemplateId"
        label="仓库模板（可选）"
        extra="留空时，Bot 入群后会先在初始化卡片中选择仓库模板，确认后再开始初始化。"
        tooltip="仅在配置绑定时从当前团队读取；保存后按模板 ID 直接使用，不再依赖当前团队空间"
      >
        <Select
          allowClear
          placeholder={teamSelected ? '选择当前团队的仓库模板（可选）' : '留空，入群后选择仓库模板'}
          options={[
            ...(bot.repositoryTemplateId && !repositoryTemplates.some((item) => item.id === bot.repositoryTemplateId)
              ? [{ value: bot.repositoryTemplateId, label: bot.repositoryTemplateName || `仓库模板 #${bot.repositoryTemplateId}` }]
              : []),
            ...repositoryTemplates.map((template) => ({ value: template.id, label: template.name })),
          ]}
        />
      </Form.Item>
      <Title level={5}>欢迎语自定义配置</Title>
      <Paragraph type="secondary" style={{ marginTop: 0 }}>
        Worktree 初始化成功后，欢迎语和操作按钮会显示在{isTeamBot ? '初始化卡片' : 'Bot 所有者收到的私聊卡片'}中。
      </Paragraph>
      <Form.Item name="worktreeWelcomeText" label="欢迎语（可选）">
        <Input.TextArea allowClear autoSize={{ minRows: 3, maxRows: 8 }} maxLength={4000} placeholder="留空时继续展示默认的 Worktree Ready 文案" />
      </Form.Item>
      <Form.Item name="worktreeWelcomeActions" label="操作按钮">
        <UserBotCardActionEditor disabled={disabled} />
      </Form.Item>
    </Form>
  </Card>;
}
