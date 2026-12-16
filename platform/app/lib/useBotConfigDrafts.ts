'use client';
import { useEffect, useRef, useState } from 'react';
import type { FormInstance } from 'antd';
import type { Provider, UserBot, WorktreeWelcomeAction } from '../components/userBotTypes';
import type { BotTargetValues } from '../components/BotConfigCards';
import type { GroupChatConfigValues } from '../components/UserBotGroupConfigCard';

interface DraftAgent { agent_id: string; is_default?: boolean; default_ai_agent_provider?: string | null }

/** A dirty section keeps its original version even when another section or polling refreshes the Bot. */
export function useBotConfigDrafts(selectedBot: UserBot | null, agents: DraftAgent[],
  targetForm: FormInstance<BotTargetValues>, worktreeForm: FormInstance<GroupChatConfigValues>,
  providerOptions: Array<{ value: Provider; label: string }>) {
  const [targetDirty, setTargetDirty] = useState(false);
  const targetBotRef = useRef<number | null>(null);
  const targetVersion = useRef<number | undefined>(undefined);
  const [groupFormDirty, setGroupFormDirty] = useState(false);
  const groupFormBotIdRef = useRef<number | null>(null);
  const groupConfigVersionRef = useRef<number | undefined>(undefined);
  const [helpText, setHelpText] = useState('');
  const [helpActions, setHelpActions] = useState<WorktreeWelcomeAction[]>([]);
  const [helpDirty, setHelpDirty] = useState(false);
  const helpBotRef = useRef<number | null>(null);
  const helpVersion = useRef<number | undefined>(undefined);
  useEffect(() => {
    const id = selectedBot?.id ?? null;
    const switchedBot = helpBotRef.current !== id;
    helpBotRef.current = id;
    if (!switchedBot && helpDirty) return;
    helpVersion.current = selectedBot?.configVersion;
    setHelpText(selectedBot?.helpText ?? '');
    setHelpActions(selectedBot?.helpActions ?? []);
    if (switchedBot) setHelpDirty(false);
  }, [selectedBot, helpDirty]);
  useEffect(() => {
    if (!selectedBot) { targetForm.resetFields(); targetBotRef.current = null; setTargetDirty(false); return; }
    const switchedBot = targetBotRef.current !== selectedBot.id;
    targetBotRef.current = selectedBot.id;
    if (!switchedBot && targetDirty) return;
    targetVersion.current = selectedBot.configVersion;
    const defaultAgent = agents.find((agent) => agent.is_default) ?? null;
    const agentId = selectedBot.agentId ?? defaultAgent?.agent_id;
    const agent = agents.find((item) => item.agent_id === agentId);
    const defaultProvider = providerOptions.some((item) => item.value === agent?.default_ai_agent_provider)
      ? agent?.default_ai_agent_provider as Provider
      : undefined;
    targetForm.setFieldsValue({
      enabled: selectedBot.conversationEnabled,
      agentId,
      taskId: selectedBot.taskId ?? undefined,
      provider: selectedBot.provider ?? defaultProvider,
    });
    if (switchedBot) setTargetDirty(false);
  }, [agents, selectedBot, targetForm, targetDirty, providerOptions]);
  useEffect(() => {
    if (!selectedBot) {
      groupFormBotIdRef.current = null;
      setGroupFormDirty(false);
      worktreeForm.resetFields();
      return;
    }
    const switchedBot = groupFormBotIdRef.current !== selectedBot.id;
    groupFormBotIdRef.current = selectedBot.id;
    if (!switchedBot && groupFormDirty) return;
    const defaultAgent = agents.find((agent) => agent.is_default) ?? null;
    const worktreeAgentId = selectedBot.worktreeAgentId ?? defaultAgent?.agent_id;
    const worktreeAgent = agents.find((item) => item.agent_id === worktreeAgentId);
    const worktreeDefaultProvider = providerOptions.some((item) => item.value === worktreeAgent?.default_ai_agent_provider)
      ? worktreeAgent?.default_ai_agent_provider as Provider
      : undefined;
    groupConfigVersionRef.current = selectedBot.configVersion;
    worktreeForm.setFieldsValue({
      topicAutoReplyEnabled: selectedBot.topicAutoReplyEnabled ?? false,
      topicAutoReplyScope: selectedBot.topicAutoReplyScope ?? 'all',
      topicAutoReplyChatIds: selectedBot.topicAutoReplyChatIds ?? [],
      replyMode: selectedBot.groupReplyMode,
      allowGroupMentionsFromOthers: selectedBot.allowGroupMentionsFromOthers,
      allowCrossTeamGroupMentions: selectedBot.allowCrossTeamGroupMentions,
      systemPrompt: selectedBot.systemPrompt,
      userAgentConfigId: selectedBot.worktreeAgentConfigId ?? undefined,
      teamAgentConfigId: selectedBot.worktreeTeamAgentConfigId ?? undefined,
      agentId: worktreeAgentId,
      agentIds: selectedBot.scope === 'team' ? selectedBot.devboxIds : undefined,
      provider: selectedBot.worktreeProvider ?? worktreeDefaultProvider,
      repositoryTemplateId: selectedBot.repositoryTemplateId ?? undefined,
      worktreeWelcomeText: selectedBot.worktreeWelcomeText,
      worktreeWelcomeActions: selectedBot.worktreeWelcomeActions,
    });
    if (switchedBot) setGroupFormDirty(false);
  }, [agents, groupFormDirty, selectedBot, worktreeForm, providerOptions]);

  return { targetVersion, setTargetDirty, groupConfigVersionRef, setGroupFormDirty,
    helpVersion, helpText, helpActions, setHelpDirty,
    setHelpText: (value: string) => { setHelpDirty(true); setHelpText(value); },
    setHelpActions: (value: WorktreeWelcomeAction[]) => { setHelpDirty(true); setHelpActions(value); },
  };
}
