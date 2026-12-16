'use client';
import { DeleteOutlined, LinkOutlined, PlusOutlined, ReloadOutlined, RobotOutlined } from '@ant-design/icons';
import { Alert, App, Avatar, Button, Card, Empty, Form, Input, Modal, Segmented, Space, Spin, Tag, Typography } from 'antd';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { withBase } from './lib/basePath';
import type { RepositoryTemplate } from '@/module/repository-templates';
import { useBotConfigDrafts } from './lib/useBotConfigDrafts';
import { useBotList, type TeamBotLink, type BotTask as Task } from './lib/useBotList';
import { useIsMobile } from './lib/useIsMobile';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import type { Provider, UserBot } from './components/userBotTypes';
import { BotProvisioningProgress, type BotProvisioning as Provisioning } from './components/BotProvisioningProgress';
import { UserBotGroupConfigCard, type GroupChatConfigValues } from './components/UserBotGroupConfigCard';
import { BotConnectionState as ConnectionState, BotDetail as Detail, BotHelpConfigCard, BotPrivateChatConfigCard, canReconnectBot as canReconnect, type BotTargetValues } from './components/BotConfigCards';
const { Paragraph, Text, Title } = Typography;
const providerOptions: Array<{ value: Provider; label: string }> = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'traex', label: 'TraeX' },
  { value: 'pi', label: 'Pi' }, { value: 'dsh', label: 'DeepSeek Harness' },
];
interface AddBotValues {
  appId: string;
  appSecret: string;
}
export default function BotsView({ scope, initialLink, initialLinkError }: { scope: 'user' | 'team'; initialLink?: TeamBotLink; initialLinkError?: string }) {
  useShellHeader({ title: scope === 'team' ? '团队机器人' : '机器人配置', fullBleed: true }, [scope]);
  const { message } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const isMobile = useIsMobile();
  const teamSpace = useTeamSpace();
  const router = useRouter();
  const { query, bots, setBots, selectedId, setSelectedId, agents, tasks, setTasks, userAgentConfigs, visibleTeamConfigs, loading, load, selectBot, waitingForLink, linkError } = useBotList(scope, initialLink, initialLinkError);
  const [form] = Form.useForm<AddBotValues>();
  const [targetForm] = Form.useForm<BotTargetValues>();
  const [worktreeForm] = Form.useForm<GroupChatConfigValues>();
  const selectedAgentId = Form.useWatch('agentId', targetForm);
  const [hoveredBotId, setHoveredBotId] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [addMode, setAddMode] = useState<'create' | 'manual'>('create');
  const [botName, setBotName] = useState('Weacon AI 助手');
  const [provisioning, setProvisioning] = useState<Provisioning | null>(null);
  const [availableProviders, setAvailableProviders] = useState<Provider[]>([]);
  const [savingTarget, setSavingTarget] = useState(false);
  const [reconnectingBotId, setReconnectingBotId] = useState<number | null>(null);
  const [deletingBotId, setDeletingBotId] = useState<number | null>(null);
  const [savingWorktree, setSavingWorktree] = useState(false);
  const [savingHelpText, setSavingHelpText] = useState(false);
  const [repositoryTemplates, setRepositoryTemplates] = useState<RepositoryTemplate[]>([]);
  useEffect(() => {
    const teamId = teamSpace.selectedTeam?.id;
    if (!teamId) { setRepositoryTemplates([]); return; }
    let active = true;
    void fetch(withBase(`/api/teams/${teamId}/repository-templates`), { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json() as { ok?: boolean; templates?: RepositoryTemplate[] };
        if (active) setRepositoryTemplates(response.ok && body.ok ? body.templates ?? [] : []);
      })
      .catch(() => { if (active) setRepositoryTemplates([]); });
    return () => { active = false; };
  }, [teamSpace.selectedTeam?.id]);
  const addBot = useCallback(async (values: AddBotValues) => {
    setAdding(true);
    try {
      const teamId = scope === 'team' ? teamSpace.selectedTeam?.id : undefined;
      if (scope === 'team' && !teamId) throw new Error('请先切换到团队空间');
      const response = await fetch(withBase(teamId ? `/api/teams/${teamId}/bots` : '/api/user/bots'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(values),
      });
      const body = await response.json() as { ok?: boolean; bot?: UserBot; error?: string };
      if (!response.ok || !body.ok || !body.bot) throw new Error(body.error || '添加机器人失败');
      setBots((current) => [body.bot as UserBot, ...current.filter((bot) => bot.id !== body.bot?.id)]);
      selectBot(body.bot.id);
      setModalOpen(false);
      form.resetFields();
      message.success('机器人已添加');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setAdding(false);
    }
  }, [form, message, scope, selectBot, teamSpace.selectedTeam?.id]);
  const startProvisioning = useCallback(async () => {
    setAdding(true);
    try {
      const response = await fetch(withBase('/api/user/bots/provision'), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: botName, teamId: scope === 'team' ? teamSpace.selectedTeam?.id ?? null : null }),
      });
      const body = await response.json() as { ok?: boolean; provisioning?: Provisioning; error?: string };
      if (!response.ok || !body.ok || !body.provisioning) throw new Error(body.error || '初始化扫码失败');
      setProvisioning(body.provisioning);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setAdding(false);
    }
  }, [botName, message, scope, teamSpace.selectedTeam?.id]);
  useEffect(() => {
    if (!provisioning || !['waiting', 'scanned', 'provisioning'].includes(provisioning.status)) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(withBase(`/api/user/bots/provision/${encodeURIComponent(provisioning.id)}`), { cache: 'no-store' });
        const body = await response.json() as { ok?: boolean; provisioning?: Provisioning; error?: string };
        if (!active) return;
        if (!response.ok || !body.ok || !body.provisioning) throw new Error(body.error || '查询创建进度失败');
        setProvisioning(body.provisioning);
        if (body.provisioning.status === 'complete' && body.provisioning.bot) {
          const bot = body.provisioning.bot;
          setBots((current) => [bot, ...current.filter((item) => item.id !== bot.id)]);
          selectBot(bot.id);
          message.success('机器人已创建、发布并绑定到平台');
        }
      } catch (error) {
        if (active) setProvisioning((current) => current ? { ...current, message: '网络波动，正在继续查询创建进度…' } : current);
      }
    }, 1500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [message, provisioning, selectBot]);

  const closeAddModal = useCallback(() => {
    if (adding || provisioning?.status === 'provisioning') return;
    if (provisioning) void fetch(withBase(`/api/user/bots/provision/${encodeURIComponent(provisioning.id)}`), { method: 'DELETE' });
    setModalOpen(false);
    setProvisioning(null);
    form.resetFields();
  }, [adding, form, provisioning?.id, provisioning?.status]);
  const changeAddMode = useCallback((value: string | number) => {
    if (provisioning) void fetch(withBase(`/api/user/bots/provision/${encodeURIComponent(provisioning.id)}`), { method: 'DELETE' });
    setAddMode(value as 'create' | 'manual');
    setProvisioning(null);
  }, [provisioning]);
  const selectedBot = bots.find((bot) => bot.id === selectedId) ?? null;
  const canCreateBot = scope === 'user' || teamSpace.selectedTeam?.my_role === 'admin';
  const currentTeamBot = selectedBot?.scope === 'team' && selectedBot.teamId === teamSpace.selectedTeam?.id && !teamSpace.selectedTeam?.archived_at;
  const canManageSelectedBot = selectedBot?.scope === 'user'
    || (currentTeamBot && teamSpace.selectedTeam?.my_role === 'admin' && selectedBot.canEditConfig === true);
  const bindingOnly = currentTeamBot && teamSpace.selectedTeam?.my_role === 'member';
  const canDeleteSelectedBot = canManageSelectedBot && selectedBot?.ownerSsoId === teamSpace.user?.id;
  const { targetVersion, setTargetDirty, groupConfigVersionRef, setGroupFormDirty, helpVersion, helpText, helpActions, setHelpText, setHelpActions, setHelpDirty } = useBotConfigDrafts(selectedBot, agents, targetForm, worktreeForm, providerOptions);
  useEffect(() => {
    if (!selectedBot?.conversationEnabled || selectedBot.connectionStatus === 'connected') return;
    const timer = window.setTimeout(() => void load(), 5_000);
    return () => window.clearTimeout(timer);
  }, [load, selectedBot?.connectionStatus, selectedBot?.conversationEnabled, selectedBot?.id]);
  const reconnectBot = useCallback(async (bot: UserBot) => {
    setReconnectingBotId(bot.id);
    try {
      const response = await fetch(withBase(`/api/user/bots/${bot.id}/reconnect`), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedConfigVersion: bot.configVersion }) });
      const body = await response.json() as { ok?: boolean; bot?: UserBot; error?: string };
      if (!response.ok || !body.ok || !body.bot) throw new Error(body.error || '重新建联失败');
      setBots((current) => current.map((item) => item.id === body.bot?.id ? body.bot as UserBot : item));
      message.success('已提交重新建联，正在等待长连接建立');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setReconnectingBotId(null);
    }
  }, [message]);
  const deleteBot = useCallback(async (bot: UserBot) => {
    setDeletingBotId(bot.id);
    try {
      const response = await fetch(withBase(`/api/user/bots/${bot.id}`), { method: 'DELETE' });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error || '删除机器人失败');
      const nextBots = bots.filter((item) => item.id !== bot.id);
      const nextId = nextBots[0]?.id ?? null;
      setBots(nextBots);
      setSelectedId(nextId);
      const params = new URLSearchParams(query);
      if (nextId) params.set('bot', String(nextId));
      else { params.delete('bot'); params.delete('team'); }
      const suffix = params.toString();
      router.replace(`${scope === 'team' ? '/team-bots' : '/bots'}${suffix ? `?${suffix}` : ''}`, { scroll: false });
      message.success('机器人已删除');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setDeletingBotId(null);
    }
  }, [bots, message, query, router, scope]);

  useEffect(() => {
    if (!selectedAgentId) { setAvailableProviders([]); return; }
    let active = true;
    void fetch(withBase(`/api/agents/${encodeURIComponent(selectedAgentId)}/action`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'aiagent-capabilities' }),
    }).then(async (response) => {
      const body = await response.json() as { body?: { result?: { providers?: Record<Provider, { available?: boolean }> } } };
      if (!active) return;
      setAvailableProviders(providerOptions.map((item) => item.value).filter((provider) => body.body?.result?.providers?.[provider]?.available));
    }).catch(() => { if (active) setAvailableProviders([]); });
    return () => { active = false; };
  }, [selectedAgentId]);
  useEffect(() => {
    if (!selectedAgentId || selectedBot?.scope !== 'team') return;
    let active = true;
    void fetch(withBase(`/api/tasks?agentId=${encodeURIComponent(selectedAgentId)}`), { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json() as { ok?: boolean; tasks?: Task[] };
        if (active && response.ok && body.ok) setTasks(body.tasks ?? []);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [selectedAgentId, selectedBot?.scope]);

  const saveTarget = useCallback(async () => {
    if (!selectedBot) return;
    try {
      const enabled = Boolean(targetForm.getFieldValue('enabled'));
      const values = enabled
        ? await targetForm.validateFields()
        : { ...targetForm.getFieldsValue(), enabled: false };
      setSavingTarget(true);
      const response = await fetch(withBase(`/api/user/bots/${selectedBot.id}`), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...values, systemPrompt: selectedBot.systemPrompt, expectedConfigVersion: targetVersion.current }),
      });
      const body = await response.json() as { ok?: boolean; bot?: UserBot; error?: string };
      if (!response.ok || !body.ok || !body.bot) throw new Error(body.error || '保存机器人对话配置失败');
      setBots((current) => current.map((bot) => bot.id === body.bot?.id ? body.bot as UserBot : bot));
      setTargetDirty(false);
      message.success('机器人对话配置已保存');
    } catch (error) {
      if (error instanceof Error) message.error(error.message);
    } finally {
      setSavingTarget(false);
    }
  }, [message, selectedBot, targetForm]);

  const saveAgentBinding = async () => {
    if (!bindingOnly || !selectedBot) return;
    const nextId = worktreeForm.getFieldValue('teamAgentConfigId');
    const target = userAgentConfigs.find(config => config.id === (nextId ?? selectedBot.worktreeTeamAgentConfigId));
    if (!target?.revision || target.readonly) {
      message.error('团队 Agent 不可用或无权修改，请刷新后重试');
      return;
    }
    setSavingWorktree(true);
    try {
      const response = await fetch(withBase(`/api/teams/${selectedBot.teamId}/agent-configs/${target.id}/bot-binding`), {
        method: nextId == null ? 'DELETE' : 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ botId: selectedBot.id, expectedConfigVersion: groupConfigVersionRef.current, expectedVersion: `team:${target.revision}` }),
      });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error || '保存 Agent 绑定失败');
      await load();
      setGroupFormDirty(false);
      message.success('团队 Agent 绑定已更新，后续新对话生效');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingWorktree(false);
    }
  };

  const saveWorktree = useCallback(async () => {
    if (!selectedBot || !canManageSelectedBot) return;
    const values = worktreeForm.getFieldsValue(true);
    const teamAgentIds = selectedBot.scope === 'team' ? values.agentIds ?? [] : [];
    const effectiveAgentId = selectedBot.scope === 'team' ? teamAgentIds[0] : values.agentId;
    if (Boolean(effectiveAgentId) !== Boolean(values.provider)) {
      message.error('DevBox 和 AI Agent 需要同时配置或同时留空');
      return;
    }
    setSavingWorktree(true);
    try {
      if (selectedBot.scope === 'team' && !teamAgentIds.length) throw new Error('团队机器人至少需要选择一个共享 DevBox');
      const response = await fetch(withBase(`/api/user/bots/${selectedBot.id}/worktree-config`), {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...values, userAgentConfigId: values.userAgentConfigId ?? null, teamAgentConfigId: values.teamAgentConfigId ?? null, agentId: effectiveAgentId, teamId: selectedBot.teamId ?? teamSpace.selectedTeam?.id ?? null, expectedConfigVersion: groupConfigVersionRef.current }),
      });
      const body = await response.json() as { ok?: boolean; bot?: UserBot; error?: string };
      if (!response.ok || !body.ok || !body.bot) throw new Error(body.error || '保存 worktree 初始化配置失败');
      setGroupFormDirty(false);
      setBots((current) => current.map((bot) => bot.id === body.bot?.id ? body.bot as UserBot : bot));
      message.success('群聊配置已保存，后续新对话使用新配置');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingWorktree(false);
    }
  }, [message, selectedBot, teamSpace.selectedTeam?.id, worktreeForm, canManageSelectedBot]);

  const saveHelpText = useCallback(async () => {
    if (!selectedBot) return;
    setSavingHelpText(true);
    try {
      const response = await fetch(withBase(`/api/user/bots/${selectedBot.id}/help-config`), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ helpText, helpActions, expectedConfigVersion: helpVersion.current }),
      });
      const body = await response.json() as { ok?: boolean; bot?: UserBot; error?: string };
      if (!response.ok || !body.ok || !body.bot) throw new Error(body.error || '保存帮助文案失败');
      setBots((current) => current.map((bot) => bot.id === body.bot?.id ? body.bot as UserBot : bot));
      setHelpDirty(false);
      message.success('帮助文案已保存');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingHelpText(false);
    }
  }, [helpActions, helpText, message, selectedBot]);

  if (linkError) return <Alert showIcon type="error" title={linkError} />;
  if (waitingForLink) return <div style={{ padding: space[6], textAlign: 'center' }}><Spin /> 正在打开目标团队的机器人…</div>;

  const taskOptions = tasks
    .filter((task) => task.agent_id === selectedAgentId && task.status === 'ready' && !task.archived_at)
    .map((task) => ({ label: task.name, value: task.task_id }));
  const picker = (
    <aside
      style={{
        width: isMobile ? '100%' : 340,
        flex: isMobile ? undefined : '0 0 340px',
        height: isMobile ? 'auto' : '100%',
        maxHeight: isMobile ? 320 : undefined,
        padding: space[3],
        background: isMobile ? undefined : s.bgSider,
        borderInlineEnd: isMobile ? undefined : `1px solid ${s.borderSecondary}`,
        borderBlockEnd: isMobile ? `1px solid ${s.borderSecondary}` : undefined,
        display: 'flex',
        flexDirection: 'column',
        gap: space[3],
        overflow: 'hidden',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space[2] }}>
        <Text strong style={{ fontSize: typography.fontSize.sm }}>{scope === 'team' ? '团队机器人' : '我的机器人'}</Text>
        <Space size={space[1]}>
          <Button type="text" size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>刷新</Button>
          <Button type="primary" size="small" icon={<PlusOutlined />} disabled={!canCreateBot} onClick={() => setModalOpen(true)}>添加</Button>
        </Space>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {loading && bots.length === 0 ? <div style={{ padding: space[6], textAlign: 'center' }}><Spin /></div> : null}
        {!loading && bots.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有机器人，点击上方添加" /> : null}
        <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
          {bots.map((bot) => {
            const active = bot.id === selectedId;
            const hovered = bot.id === hoveredBotId;
            return (
              <Card
                key={bot.id}
                size="small"
                onMouseEnter={() => setHoveredBotId(bot.id)}
                onMouseLeave={() => setHoveredBotId(null)}
                onClick={() => selectBot(bot.id)}
                className="weacon-select-card"
                data-active={active}
                data-hovered={hovered || undefined}
                styles={{ body: { padding: space[3] } }}
              >
                <Space align="start" size={space[3]} style={{ width: '100%' }}>
                  <Avatar size={40} src={bot.avatarUrl || undefined} icon={<RobotOutlined />} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Text strong={active} ellipsis style={{ display: 'block' }}>{bot.name}</Text>
                    <Tag style={{ marginTop: space[1] }}>{bot.scope === 'team' ? '团队级别' : 'User 级别'}</Tag>
                    <Text type="secondary" ellipsis style={{ display: 'block', fontSize: typography.fontSize.xs }}>{bot.appId}</Text>
                  </div>
                  <ConnectionState status={bot.connectionStatus} compact />
                </Space>
              </Card>
            );
          })}
        </Space>
      </div>
    </aside>
  );

  return (
    <>
      <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', height: '100%', minHeight: 0 }}>
        {picker}
        <main style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: isMobile ? space[3] : space[6] }}>
          {selectedBot ? (
            <div style={{ width: '100%', maxWidth: 760, margin: '0 auto' }}>
              {selectedBot.metadataError ? <Alert showIcon type="warning" message="应用信息暂时无法刷新" description={selectedBot.metadataError} style={{ marginBottom: space[4] }} /> : null}
              {!canManageSelectedBot ? <Alert showIcon type="info" message={bindingOnly ? '你可以在群聊配置中绑定、更换或解绑团队 Agent。其他设置由团队管理员维护。'
                : selectedBot.scope === 'team' ? '当前只能查看团队机器人配置' : '仅机器人 Owner 可编辑'} style={{ marginBottom: space[4] }} /> : null}
              <Card styles={{ body: { padding: isMobile ? space[4] : space[6] } }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: space[4], marginBottom: space[6] }}>
                  <Space align="start" size={space[4]}>
                    <Avatar size={72} src={selectedBot.avatarUrl || undefined} icon={<RobotOutlined />} />
                    <div style={{ minWidth: 0 }}>
                      <Title level={3} style={{ margin: 0 }}>{selectedBot.name}</Title>
                      <Tag>{selectedBot.scope === 'team' ? '团队级别' : 'User 级别'}</Tag>
                      <Paragraph type="secondary" style={{ margin: `${space[1]}px 0 0`, whiteSpace: 'pre-wrap' }}>
                        {selectedBot.description || '暂无应用描述'}
                      </Paragraph>
                    </div>
                  </Space>
                  <Space size={space[1]} wrap>
                    <Button
                      type="link"
                      icon={<LinkOutlined />}
                      href={`https://open.larkoffice.com/app/${encodeURIComponent(selectedBot.appId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >开放平台配置</Button>
                    {canDeleteSelectedBot ? (
                      <Button
                        danger
                        type="text"
                        icon={<DeleteOutlined />}
                        loading={deletingBotId === selectedBot.id}
                        onClick={() => Modal.confirm({
                          title: `删除机器人“${selectedBot.name}”？`,
                          content: '删除后将断开长连接并清除该机器人的消息和配置记录，此操作不可恢复。',
                          okText: '删除',
                          okButtonProps: { danger: true },
                          cancelText: '取消',
                          onOk: () => deleteBot(selectedBot),
                        })}
                      >删除</Button>
                    ) : null}
                  </Space>
                </div>
                <Space direction="vertical" size={space[4]} style={{ width: '100%' }}>
                  <Detail label="App ID" value={selectedBot.appId} copyable />
                  <Detail label="App Secret" value={selectedBot.appSecretMasked} />
                  <Detail label="Owner" value={selectedBot.ownerSsoId} />
                  <div>
                    <Space size={space[2]} wrap>
                      <Text type="secondary">长连接</Text>
                      <ConnectionState status={selectedBot.connectionStatus} />
                      {canReconnect(selectedBot.connectionStatus) ? (
                        <Button size="small" disabled={!canManageSelectedBot} loading={reconnectingBotId === selectedBot.id} onClick={() => void reconnectBot(selectedBot)}>重新建联</Button>
                      ) : null}
                    </Space>
                    {selectedBot.lastEventAt ? <Text type="secondary" style={{ display: 'block', marginTop: space[1] }}>最近消息：{new Date(selectedBot.lastEventAt).toLocaleString('zh-CN')}</Text> : null}
                    {selectedBot.connectionError ? <Alert type="error" showIcon message="长连接失败" description={selectedBot.connectionError} style={{ marginTop: space[2] }} /> : null}
                  </div>
                </Space>
              </Card>
              <BotPrivateChatConfigCard form={targetForm} agents={agents} selectedAgentId={selectedAgentId} taskOptions={taskOptions} providerOptions={providerOptions} availableProviders={availableProviders} saving={savingTarget} disabled={!canManageSelectedBot || savingTarget} onDirty={() => setTargetDirty(true)} onSave={() => void saveTarget()} />
              <UserBotGroupConfigCard
                form={worktreeForm}
                bot={selectedBot}
                agents={agents}
                userAgentConfigs={userAgentConfigs}
                teamAgentConfigs={visibleTeamConfigs?.entries ?? []}
                loadingTeamAgentConfigs={scope === 'user' && !visibleTeamConfigs}
                teamAgentConfigsFailed={visibleTeamConfigs?.failed === true}
                providerOptions={providerOptions}
                repositoryTemplates={repositoryTemplates}
                teamSelected={Boolean(teamSpace.selectedTeam)}
                saving={savingWorktree}
                disabled={!canManageSelectedBot || savingWorktree}
                bindingOnly={bindingOnly}
                onSave={() => void (bindingOnly ? saveAgentBinding() : saveWorktree())}
                onDirty={() => setGroupFormDirty(true)}
              />
              <BotHelpConfigCard value={helpText} actions={helpActions} saving={savingHelpText} disabled={!canManageSelectedBot || savingHelpText} onValueChange={setHelpText} onActionsChange={setHelpActions} onSave={() => void saveHelpText()} />
            </div>
          ) : <Empty description={scope === 'team' && !teamSpace.selectedTeam ? '请先切换到团队空间' : '从左侧选择机器人查看详情'} style={{ padding: space[8] }} />}
        </main>
      </div>
      <Modal
        title="添加机器人"
        open={modalOpen}
        width={680}
        styles={{ body: { maxHeight: 'calc(100vh - 220px)', overflowY: 'auto' } }}
        destroyOnClose
        onCancel={closeAddModal}
        footer={addMode === 'manual' ? undefined : (
          <Space>
            <Button onClick={closeAddModal} disabled={adding || provisioning?.status === 'provisioning'}>{provisioning?.status === 'complete' ? '完成' : '取消'}</Button>
            {!provisioning || ((provisioning.status === 'failed' || provisioning.status === 'expired') && !provisioning.appId) ? <Button type="primary" loading={adding} onClick={() => void startProvisioning()}>{provisioning ? '重新创建' : '生成扫码二维码'}</Button> : null}
          </Space>
        )}
        okText="验证并添加"
        cancelText="取消"
        confirmLoading={adding}
        onOk={addMode === 'manual' ? () => void form.submit() : undefined}
      >
        <Segmented block disabled={provisioning?.status === 'provisioning'} value={addMode} options={[{ label: '一键创建（推荐）', value: 'create' }, { label: '绑定已有应用', value: 'manual' }]} onChange={changeAddMode} style={{ marginBottom: space[4] }} />
        {addMode === 'create' ? (
          <div>
            {!provisioning ? (
              <>
                <Alert
                  showIcon
                  type="info"
                  message={<span style={{ color: s.textPrimary }}>一次扫码完成创建</span>}
                  description={<span style={{ color: s.textPrimary }}>扫码确认后，平台会以你的开发者身份创建飞书自建应用，开启机器人和长连接，配置消息事件与卡片回调，发布版本并安全绑定凭证。</span>}
                  style={{ marginBottom: space[4], color: s.textPrimary, background: s.bgHover, borderColor: s.border }}
                />
                <Form.Item label="机器人名称" style={{ marginBottom: 0 }}>
                  <Input value={botName} onChange={(event) => setBotName(event.target.value)} maxLength={50} placeholder="Weacon AI 助手" />
                </Form.Item>
              </>
            ) : (
              <BotProvisioningProgress provisioning={provisioning} />
            )}
          </div>
        ) : (
          <>
            <Paragraph type="secondary">填写飞书自建应用凭证。平台会验证凭证并实时读取应用名称、头像和描述。</Paragraph>
            <Form form={form} layout="vertical" requiredMark={false} onFinish={(values) => void addBot(values)}>
              <Form.Item name="appId" label="App ID" rules={[{ required: true, message: '请输入 App ID' }, { pattern: /^cli_[A-Za-z0-9]+$/, message: 'App ID 应以 cli_ 开头' }]}>
                <Input autoComplete="off" placeholder="cli_xxxxxxxxxxxxxxxx" maxLength={128} />
              </Form.Item>
              <Form.Item name="appSecret" label="App Secret" rules={[{ required: true, message: '请输入 App Secret' }]}>
                <Input.Password autoComplete="new-password" placeholder="请输入 App Secret" maxLength={512} />
              </Form.Item>
            </Form>
          </>
        )}
      </Modal>
    </>
  );
}
