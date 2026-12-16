'use client';
import { AgentProviderIcon } from './components/AgentProviderIcon';

import { useExternalSessionRefresh } from './lib/useExternalSessionRefresh';
import { usePageEventSource } from './lib/usePageEventSource';

import { ChatMessageOrigin, type MessageOrigin } from './components/ChatMessageOrigin';

// Weacon Platform — 任务 chat 实时对话面板
// ===========================================================================
// 右栏对话页。进入某个 chat 时：
//   1. GET /api/tasks/chat/{chatId}/history 优先从 DevBox 原生 session JSONL 回填历史，callbacks 兜底。
//   2. new EventSource(/api/tasks/chat/{chatId}/stream) 订阅实时事件（SSE）。
// 每条事件是 agent 侧 claude `--output-format stream-json` 的一行，经 callback →
// bus → SSE 推来。我们按 seq 累积、把 stream-json 事件归约成消息气泡渲染。
// 发送：POST /api/tasks/chat/send，本地立刻追加 user 气泡，assistant 回复靠 SSE 推。
//
// 约定同 repos-view / home-view：withBase fetch、App.useApp() 反馈、tokens 内联样式。
// ===========================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent, KeyboardEvent, ReactNode } from 'react';
import { App, Button, Dropdown, Empty, Space, Spin, Tooltip, Typography } from 'antd';
import type { InputRef } from 'antd';
import { BranchesOutlined, CheckCircleOutlined, DownOutlined, LoadingOutlined } from '@ant-design/icons';
import { withBase } from './lib/basePath';
import { useClaudeEffort } from './use-claude-effort';
import { ClaudeEffortSelector } from './tasks-claude-effort-selector';
import { useReadChatCompletions } from './lib/NotificationContext';
import { ChatHistoryPreviewError, ChatHistoryPreviewRefresh } from './components/ChatHistoryPreviewControls';
import { ChatTimelineNotice } from './components/ChatTimelineNotice';
import { chatNoticeDetail, chatTurnNotice, type ChatTurnNotice } from './lib/chatTurnNotice';
import { chatHistoryPreviewThroughId, chatHistoryPreviewUnavailable } from './lib/chatHistoryPreview';
import { composerTrigger, replaceComposerTrigger } from './lib/composerCompletion.mjs';
import { resolveComposerSubmitIntent } from './lib/composerSubmitIntent.mjs';
import { ChatUserReferenceProgress, useChatUserReferences } from './components/ChatUserReferences';
import { useChatSteering } from './components/useChatSteering';
import { useChatSubmitGuard } from './components/useChatSubmitGuard';
import { ChatComposerInput } from './components/ChatComposerInput';
import { ChatAgentMentionText } from './components/ChatAgentMention';
import { ChatComposerFrame } from './components/ChatComposerFrame';
import { ChatRunningActionButton, ChatSendButton } from './components/ChatRunningActionButton';
import { useChatInteraction } from './components/useChatInteraction';
import { ChatSteeringReceipts } from './components/ChatSteeringReceipts';
import { acceptUserMessage, reconcileAcceptedUserMessages } from './lib/acceptedUserMessages.mjs';
import {
  describeClaudeActivity,
  failRunningClaudeActivities,
  finishClaudeActivity,
} from './lib/claudeActivity.mjs';
import { parseClaudeSkillInjection } from './lib/claudeSkillInjection.mjs';
import { resolveClaudeAskUserToolResult } from './lib/claudeAskUserResult.mjs';
import {
  claudeSkillCommandPrompt,
  claudeSkillMentionForPrompt,
  claudeToolResultText,
  finishRunningSubagents,
  isClaudeAsyncAgentLaunchResult,
  normalizeClaudeMessageContent,
  parseClaudeCommandMessage,
  parseClaudeLocalCommand,
  parseClaudeTaskNotification,
} from './lib/claudeProtocolMessage.mjs';
import { userSessionDisplayText } from './lib/userReferencePrompt.mjs';
import { parseObserverPrompt } from './lib/observerPrompt';
import { parseFeishuCurrentRequest } from '@/module/user-bot-gateway/bot-prompt-context';
import { agentMentionToken, assertNoSelfChatMention, chatMentionDisplayText, pruneChatMentions, SELF_CHAT_REFERENCE_ERROR } from './lib/chatMentions.mjs';
import { replacePastedTaskChatUrl } from './lib/chatMentionPaste.mjs';
import {
  acknowledgePendingUser,
  canonicalUserCount,
  confirmedPendingUser,
  compareChatEvents,
  failPendingUser,
  reconcilePendingUsers,
  removePendingUser,
  startedEventIdentity,
} from './lib/pendingUserMessages.mjs';
import { notifyChatSharingChanged } from './lib/chatSharingEvents';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { ChatMessageAvatar, type ChatMessageActor } from './components/ChatMessageAvatar';
import { ChatPromptOriginal } from './components/ChatPromptOriginal';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { BusinessTag } from './components/BusinessTag';
import {
  ChatAttachmentPicker,
  ChatResourceDropOverlay,
  ChatResourceGallery,
  CollaborationUserTag,
  type ChatResource,
  type CollaborationTarget,
  useChatImagePaste,
  useChatResourceDrop,
  useChatResourceUpload,
} from './components/ChatResources';
import { CHAT_MESSAGE_QUEUE_LIMIT, ChatMessageQueue, projectChatQueueFeedback, usePersistentChatMessageQueue } from './components/ChatMessageQueue';
import { useClaudeStartupRecovery } from './components/useClaudeStartupRecovery';
import { ComposerUserTree } from './components/ComposerUserTree';
import { ComposerChatTree, type ComposerChatTreeHandle } from './components/ComposerChatTree';
import { ComposerDevboxTree } from './components/ComposerDevboxTree';
import { insertDevboxTarget, restoreDevboxTargetDraft } from './lib/composerDevboxTarget';
import { devboxMentionRange, isDevboxCreateDraft, type DevboxTargetMention } from './lib/chatDevboxTarget.mjs';
import { ComposerCategoryTabs, compareComposerMentionGroups, composerMentionGroup, nextComposerCategory, type ComposerCategory } from './components/ComposerCategoryTabs';
import { ComposerSuggestionsPopover } from './components/ComposerSuggestionsPopover';
import { ComposerMatchText, fuzzyMatch } from './components/ComposerMatchText';
import { ComposerSkillOption } from './components/ComposerSkillOption';
import type { SkillOriginInput } from './lib/skillOrigin.mjs';
import { rankSkills } from './lib/skillSearch.mjs';
import { ChatWorkingDirectoryBar } from './components/ChatWorkingDirectoryBar';
import { ChatMessageActions, TimestampedBubble } from './components/ChatTimestamp';
import { VirtualChatList } from './components/VirtualChatList';
import { ChatSearchTarget } from './components/ChatSearchContext';
import type { ChatSearchHistoryState } from './components/useChatSearch';
import { ChatOperationGroup, chatOperationItemGap, useChatOperationExpansion } from './components/ChatOperationGroup';
import { groupChatOperations, type GroupedChatListItem } from './lib/chatOperationGroups';
import { buildChatHistoryEntries } from './lib/chatHistoryEntries';
import { ChatUserSessionPromptTags, ChatSessionPromptTags, ChatSkillPromptTag, parseChatSessionPrompt } from './components/ChatSessionPrompt';
import { AgentChatDispatchCards, mergeAgentDispatchMessages, useAgentChatDispatches } from './components/AgentChatDispatches';
import { ChatSubagentResultCard, parseSubagentResult } from './components/ChatSubagentResult';
import { ChatMarkdown } from './components/ChatMarkdown';
import chatMarkdownStyles from './components/ChatMarkdown.module.css';
import { ChatInlineImageGallery, extractChatInlineImages, type ChatInlineImage } from './components/ChatInlineImages';
import {
  AskUserQuestionCard,
  type AskUserAnswers,
  type AskUserInteraction,
  type AskUserStatus,
} from './components/AskUserQuestionCard';
import { ClaudeActivityCard, type ClaudeActivity, type ClaudeActivityCategory } from './components/ClaudeActivityCard';
import { ToolActivityLine } from './components/ToolActivityLine';
import { type ComposerMention, insertComposerIndent, useChatComposerDraft, useChatQueryHistory, useTaskWorkingDirectory } from './tasks-chat-composer-state';
import { ADD_PATH_TO_CHAT_EVENT, type AddPathToChatRequest } from './lib/chatComposerEvents';
import { ChatContextIndicator } from './components/ChatContextIndicator';
import { ShellResumeButton } from './components/ShellResumeButton';
import { ChatSessionId } from './components/ChatSessionId';
import {
  ClaudeBackgroundTaskBanner,
  normalizeClaudeBackgroundTasks,
  type ClaudeBackgroundTask,
} from './components/ClaudeBackgroundTaskBanner';
import {
  CHAT_QUEUE_DISPATCH_DEFERRED,
  CHAT_QUEUE_DISPATCH_FAILED,
  CHAT_QUEUE_DISPATCH_SENT,
  chatDraftDisposition,
  chatSendError,
  isActiveTurnConflict,
} from './lib/chatQueueDispatch.mjs';

const { Text } = Typography;

type ClaudePermissionMode = 'fullAccess' | 'acceptEdits' | 'auto' | 'manual' | 'plan';

interface QueuedChatMessage {
  restoreOnFailure?: boolean;
  origin?: MessageOrigin;
  status?: string;
  id: string;
  text: string;
  blocked?: boolean;
  resources: ChatResource[];
  mentions: ComposerMention[];
  collaborationTarget: CollaborationTarget | null;
  cwdRepo?: string;
  cwdPath: string;
}

interface PendingUserMessage {
  requestId: string;
  baselineUserCount: number;
  text: string;
  resources: ChatResource[];
  mentions: ComposerMention[];
  status: 'sending' | 'failed';
}

const CLAUDE_PERMISSION_MODES: ClaudePermissionMode[] = ['fullAccess', 'acceptEdits', 'auto', 'manual', 'plan'];
const CLAUDE_PERMISSION_MODE_META: Record<ClaudePermissionMode, {
  label: string;
  description: string;
  color: string;
  background: string;
  border: string;
}> = {
  fullAccess: {
    label: '全部授权',
    description: '跳过权限确认',
    color: 'var(--bx-text-secondary)',
    background: 'var(--bx-bg-subtle)',
    border: 'var(--bx-border)',
  },
  acceptEdits: {
    label: '接受编辑',
    description: '自动接受文件编辑',
    color: 'var(--bx-text-secondary)',
    background: 'var(--bx-bg-subtle)',
    border: 'var(--bx-border)',
  },
  auto: {
    label: '自动模式',
    description: '由 Claude 自动处理权限',
    color: 'var(--bx-text-secondary)',
    background: 'var(--bx-bg-subtle)',
    border: 'var(--bx-border)',
  },
  manual: {
    label: '手动模式',
    description: '每次按常规权限规则确认',
    color: 'var(--bx-text-secondary)',
    background: 'var(--bx-bg-subtle)',
    border: 'var(--bx-border)',
  },
  plan: {
    label: '计划模式',
    description: '仅探索和制定计划',
    color: 'var(--bx-color-accent)',
    background: 'var(--bx-color-accent-soft)',
    border: 'var(--bx-control-focus-border)',
  },
};

// ── 事件/消息模型 ────────────────────────────────────────────────────────────

/** 一条从 history/SSE 拿到的原始 chat 事件（payload 里含 stream-json event）。 */
interface RawChatEvent {
  callbackId?: number;
  actionId?: string;
  createdAt?: string;
  receivedOrder: number;
  stage: string; // started | progress | response-ready | response-resumed | chat-done | chat-failed
  payload: {
    chatId?: string;
    actor?: ChatMessageActor;
  origin?: MessageOrigin;
    seq?: number;
    event?: StreamJsonEvent; // stdout 的 stream-json 事件
    events?: StreamJsonEvent[]; // 新 Agent 将短窗口内的事件批量投递
    stream?: string; // 'stderr'
    text?: string; // stderr 文本 / 用户消息
    error?: string;
    code?: number;
    native?: boolean;
    interaction?: AskUserInteraction;
    requestId?: string;
    toolUseId?: string;
    answers?: AskUserAnswers;
    [k: string]: unknown;
  };
}

/** claude stream-json 的一行（子集，够渲染即可）。 */
interface StreamJsonEvent {
  weaconActor?: ChatMessageActor;
  weaconOrigin?: MessageOrigin;
  weaconMessageId?: string;
  weaconResources?: ChatResource[];
  type?: string; // 'system' | 'assistant' | 'user' | 'result' | 'raw' | ...
  subtype?: string;
  parent_tool_use_id?: string | null;
  message?: {
    id?: string;
    role?: string;
    content?: Array<{
      type?: string; // 'text' | 'tool_use' | 'tool_result'
      text?: string;
      id?: string;
      name?: string; // tool_use: 工具名
      input?: unknown; // tool_use: 入参
      tool_use_id?: string; // tool_result: 对应的 tool_use id
      is_error?: boolean;
      content?: unknown; // tool_result
    }> | string;
  };
  event?: {
    type?: string;
    message?: { id?: string };
    delta?: { type?: string; text?: string };
  };
  result?: string;
  is_error?: boolean;
  [k: string]: unknown;
}

/** 归约后用于渲染的一条消息。 */
interface MessageBase {
  actor?: ChatMessageActor;
  origin?: MessageOrigin;
  key: string;
  occurredAt?: string;
  turnKey?: string;
  nativeMessageIds?: string[];
  clientMessageIds?: string[];
  localSubmission?: boolean;
  native?: boolean;
}

type SubagentActivity =
  | { key: string; kind: 'text' | 'tool' | 'result'; name?: string; text: string }
  | { key: string; kind: 'subagent'; subagent: SubagentMessage };

type SubagentMessage = MessageBase & {
  kind: 'subagent';
  name: string;
  input: unknown;
  turnKey: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  activities: SubagentActivity[];
};

type ChatMessage =
  | (MessageBase & { kind: 'user'; text: string; images?: ChatInlineImage[]; skillName?: string; resources?: ChatResource[]; mentions?: ComposerMention[]; actionId?: string })
  | (MessageBase & { kind: 'assistant'; text: string })
  | (MessageBase & { kind: 'command'; name: string; message: string; args?: string; role: 'user' | 'assistant' })
  | (MessageBase & { kind: 'skill'; name: string; baseDirectory: string; content: string })
  | (MessageBase & { kind: 'image'; images: ChatInlineImage[]; role: 'user' | 'assistant' })
  | (MessageBase & { kind: 'compaction' })
  | (MessageBase & {
    kind: 'ask-user';
    interaction: AskUserInteraction;
    status: AskUserStatus;
    answers?: AskUserAnswers;
  })
  | ClaudeActivity
  | SubagentMessage
  | (MessageBase & (ChatTurnNotice | { kind: 'diagnostic'; text: string }));

interface ComposerCommand extends SkillOriginInput {
  name: string;
  description?: string;
  source?: string;
}

type ComposerCommandGroup = 'plugin-skill' | 'skill' | 'command';

const COMMAND_GROUP_ORDER: Record<ComposerCommandGroup, number> = {
  'plugin-skill': 0,
  skill: 1,
  command: 2,
};

function commandGroup(command: ComposerCommand): ComposerCommandGroup {
  if (command.source === 'plugin') return 'plugin-skill';
  if (command.source === 'skill') return 'skill';
  return 'command';
}

function commandGroupLabel(group: ComposerCommandGroup): string {
  if (group === 'plugin-skill') return 'Plugin Skills';
  if (group === 'skill') return 'Skills';
  return '其他 Commands';
}

function compareComposerCommands(left: ComposerCommand, right: ComposerCommand): number {
  const groupOrder = COMMAND_GROUP_ORDER[commandGroup(left)] - COMMAND_GROUP_ORDER[commandGroup(right)];
  return groupOrder || left.name.localeCompare(right.name);
}

interface ComposerModel {
  id: string;
  displayName?: string;
}

interface MentionItem extends SkillOriginInput {
  kind: ComposerCategory;
  id: string;
  label: string;
  agentConfigId?: number;
  agentScope?: 'personal' | 'team';
  teamId?: number;
  detail?: string;
  userId?: string;
  email?: string | null;
  name?: string;
  description?: string;
  chatId?: string;
  provider?: string;
  requirementName?: string;
  enabled?: boolean;
  mentionOrder?: number;
  createdAt?: string;
}

type ComposerOption =
  | { key: string; type: 'command'; command: ComposerCommand }
  | { key: string; type: 'model'; model: ComposerModel }
  | { key: string; type: 'mention'; mention: MentionItem };

const CLAUDE_FALLBACK_COMMANDS: ComposerCommand[] = [
  { name: 'model', description: '切换当前对话模型', source: 'builtin' },
  { name: 'effort', description: '切换当前对话推理强度（下轮生效）', source: 'builtin' },
  { name: 'plan', description: '切换计划模式', source: 'builtin' },
  { name: 'goal', description: '设置或查看当前对话目标', source: 'builtin' },
  { name: 'clear', description: '清空当前 Claude 对话上下文', source: 'builtin' },
  { name: 'review', description: '审查当前代码变更', source: 'skill' },
];

// /compact 不再从输入框触发，改由底部上下文指示条右侧按钮驱动，避免用户
// 敲带 mention / 附件的 /compact 时被前置 prompt 打断 CLI 的 slash 前缀识别。
function stripCompactCommand(commands: ComposerCommand[]): ComposerCommand[] {
  return commands.filter((command) => command.name !== 'compact');
}

function eventIdentity(event: RawChatEvent): string {
  if (event.stage === 'message-accepted' && event.payload.messageId) return `message-accepted:${event.payload.messageId}`;
  // Optimistic and Agent started events share the dispatch request/action id.
  const startedIdentity = startedEventIdentity(event);
  if (startedIdentity) return startedIdentity;
  if (event.callbackId != null) return `callback:${event.callbackId}`;
  if (event.stage === 'interaction-request' && event.payload.interaction?.requestId) {
    return `interaction-request:${event.payload.interaction.requestId}`;
  }
  if (event.stage === 'interaction-resolved' && event.payload.requestId) {
    return `interaction-resolved:${event.payload.requestId}`;
  }
  if (event.stage === 'interaction-cleared' && (event.payload.requestId || event.payload.toolUseId)) {
    return `interaction-cleared:${event.payload.requestId ?? event.payload.toolUseId}`;
  }
  return [
    event.actionId ?? 'unknown-action',
    event.payload.seq ?? event.receivedOrder,
    event.stage,
    event.payload.event?.type ?? event.payload.stream ?? '',
  ].join(':');
}

/**
 * 同一 action 以 Agent seq 为准，避免浏览器与 DevBox 时钟偏差把 optimistic
 * user turn 排到 progress 后面；跨 action 再按 callback、时间和接收顺序排列。
 */
function compareEvents(left: RawChatEvent, right: RawChatEvent): number {
  return compareChatEvents(left, right);
}

/** 合并 history 与 SSE 的重叠事件，同时始终恢复为服务端产生的时间顺序。 */
function mergeEvents(current: RawChatEvent[], incoming: RawChatEvent[]): RawChatEvent[] {
  const merged = new Map<string, RawChatEvent>();
  for (const event of [...current, ...incoming]) {
    const key = eventIdentity(event);
    const previous = merged.get(key);
    merged.set(key, previous ? { ...previous, ...event, payload: { ...previous.payload, ...event.payload } } : event);
  }
  return [...merged.values()].sort(compareEvents);
}

/**
 * 把一批原始事件（按 callback 时间线排序）归约成消息列表。stream-json 里 assistant 消息可能分多
 * 条 text/tool_use，这里逐个展开成气泡。用户消息不走 SSE（本地追加），history 回放时
 * stream-json 的 `user` 事件也解析出来兜底。
 */
function reduceEvents(events: RawChatEvent[]): ChatMessage[] {
  const msgs: ChatMessage[] = [];
  const activityIndexes = new Map<string, number>();
  const subagents = new Map<string, SubagentMessage>();
  const partialMessages = new Map<string, {
    actionId?: string; child?: SubagentMessage; key: string; scope: string; text: string; occurredAt?: string;
  }>();
  const activePartialByScope = new Map<string, string>();
  const terminalErrorIndexes = new Map<string, number>();
  const fallbackErrors = new Map<string, string[]>();
  const interactionIndexes = new Map<string, number>();
  const interactionIndexesByToolUseId = new Map<string, number>();
  let currentTurnKey = 'initial';
  const sorted = [...events].sort(compareEvents);
  const failedActionIds = new Set(sorted.flatMap((event) => event.stage === 'chat-failed' && event.actionId ? [event.actionId] : []));
  const flushPartialMessages = (actionId?: string) => {
    for (const [messageId, partial] of partialMessages) {
      if (actionId && partial.actionId !== actionId) continue;
      partialMessages.delete(messageId);
      if (activePartialByScope.get(partial.scope) === messageId) activePartialByScope.delete(partial.scope);
      if (!partial.text.trim()) continue;
      if (partial.child) partial.child.activities.push({ key: partial.key, kind: 'text', text: partial.text });
      else msgs.push({ key: partial.key, kind: 'assistant', text: partial.text, occurredAt: partial.occurredAt });
    }
  };
  for (const ev of sorted) {
    const eventKey = eventIdentity(ev);
    if (ev.stage === 'interaction-request' && ev.payload.interaction?.type === 'ask-user-question') {
      const interaction = ev.payload.interaction;
      // 同一次提问会同时出现在 Claude 原生 stream-json（AskUserQuestion
      // tool_use）和平台 interaction-request 中。两者 requestId 不同，但
      // toolUseId 相同；复用原位置，避免先渲染一张 stale 卡、再追加 pending 卡。
      const existingIndex = interactionIndexes.get(interaction.requestId)
        ?? interactionIndexesByToolUseId.get(interaction.toolUseId);
      const message: ChatMessage = {
        key: `interaction:${interaction.requestId}`,
        kind: 'ask-user',
        interaction,
        status: 'pending',
        occurredAt: ev.createdAt ?? interaction.createdAt,
      };
      if (existingIndex == null) {
        interactionIndexes.set(interaction.requestId, msgs.length);
        interactionIndexesByToolUseId.set(interaction.toolUseId, msgs.length);
        msgs.push(message);
      } else {
        interactionIndexes.set(interaction.requestId, existingIndex);
        interactionIndexesByToolUseId.set(interaction.toolUseId, existingIndex);
        msgs[existingIndex] = message;
      }
      continue;
    }
    if (ev.stage === 'interaction-resolved' && ev.payload.requestId) {
      const existingIndex = interactionIndexes.get(ev.payload.requestId);
      if (existingIndex != null) {
        const existing = msgs[existingIndex];
        if (existing.kind === 'ask-user') {
          msgs[existingIndex] = {
            ...existing,
            status: 'answered',
            answers: ev.payload.answers,
          };
        }
      }
      continue;
    }
    if (ev.stage === 'interaction-cleared') {
      const existingIndex = (ev.payload.requestId ? interactionIndexes.get(ev.payload.requestId) : undefined)
        ?? (ev.payload.toolUseId ? interactionIndexesByToolUseId.get(ev.payload.toolUseId) : undefined);
      const existing = existingIndex == null ? null : msgs[existingIndex];
      if (existingIndex != null && existing?.kind === 'ask-user') {
        msgs[existingIndex] = { ...existing, status: 'stale', answers: undefined };
      }
      continue;
    }
    if (ev.stage === 'started') {
      currentTurnKey = `${eventKey}:turn`;
      const text = String(ev.payload.text ?? '').trim();
      const resources = Array.isArray(ev.payload.resources) ? ev.payload.resources as ChatResource[] : [];
      const mentions = Array.isArray(ev.payload.mentions) ? ev.payload.mentions as ComposerMention[] : [];
      const skillMention = mentions.find((mention) => mention.kind === 'skill' && mention.name);
      if (text || resources.length) msgs.push({
        key: `${eventKey}:user`,
        kind: 'user',
        actor: ev.payload.actor, origin: ev.payload.origin,
        text,
        skillName: skillMention?.name ? `/${skillMention.name.replace(/^\//, '')}` : undefined,
        resources,
        mentions,
        actionId: ev.actionId,
        native: ev.payload.native === true,
        localSubmission: ev.payload.localSubmission === true,
        clientMessageIds: ev.payload.actor && typeof ev.payload.messageId === 'string' ? [ev.payload.messageId] : [],
        nativeMessageIds: [ev.payload.nativeMessageId, ev.payload.messageId].filter((id): id is string => typeof id === 'string'),
        occurredAt: ev.createdAt,
        turnKey: currentTurnKey,
      });
      continue;
    }
    if (ev.stage === 'chat-failed') {
      const failedActionId = ev.actionId ?? '';
      const finalized = failRunningClaudeActivities(msgs, failedActionId, ev.createdAt) as ChatMessage[];
      msgs.splice(0, msgs.length, ...finalized);
      finishRunningSubagents(subagents.values(), ev.payload.interrupted ? 'interrupted' : 'failed');
      if (ev.actionId) flushPartialMessages(ev.actionId);
      const failureKey = ev.actionId ?? eventIdentity(ev);
      const notice: ChatMessage = { key: `${failureKey}:error`, ...chatTurnNotice(ev.payload, 'Claude Code 对话失败'), occurredAt: ev.createdAt };
      const existingIndex = terminalErrorIndexes.get(failureKey);
      if (existingIndex == null) {
        terminalErrorIndexes.set(failureKey, msgs.length);
        msgs.push(notice);
      } else {
        msgs[existingIndex] = notice;
      }
      continue;
    }
    if (ev.stage === 'chat-done') {
      finishRunningSubagents(subagents.values(), 'completed');
      continue;
    }
    if (ev.stage !== 'progress') continue;
    if (ev.payload.stream === 'stderr') {
      const t = String(ev.payload.text ?? '').trim();
      if (t) msgs.push({ key: `${eventKey}:stderr`, kind: 'diagnostic', text: t, occurredAt: ev.createdAt });
      continue;
    }
    const streamEvents = Array.isArray(ev.payload.events)
      ? ev.payload.events
      : ev.payload.event
        ? [ev.payload.event]
        : [];
    for (const [batchIndex, e] of streamEvents.entries()) {
    // Old native UUIDs are not client IDs. Only Platform ledger attribution
    // proves that a persisted Claude UUID belongs to a submitted request.
    const clientMessageIds = e.type === 'user' && (e.weaconActor ?? ev.payload.actor)
      ? [e.weaconMessageId, ev.payload.messageId].filter((id): id is string => typeof id === 'string') : [];
    const child = e.parent_tool_use_id ? subagents.get(e.parent_tool_use_id) : undefined;
    const scopedKey = `${eventKey}:batch:${batchIndex}`;
    if (e.type === 'system' && (e.subtype === 'compact_boundary' || e.subtype === 'compact')) {
      msgs.push({ key: `${scopedKey}:compaction`, kind: 'compaction', occurredAt: ev.createdAt });
      continue;
    }
    if (e.type === 'system' && e.subtype === 'local_command') {
      const localCommand = parseClaudeLocalCommand(e.content);
      if (!localCommand) continue;
      if (localCommand.kind === 'command') {
        currentTurnKey = `${scopedKey}:turn`;
        msgs.push({
          key: `${scopedKey}:local-command`,
          kind: 'command',
          name: localCommand.name,
          message: localCommand.message,
          role: 'user',
          actor: e.weaconActor ?? ev.payload.actor, origin: e.weaconOrigin ?? ev.payload.origin,
          occurredAt: ev.createdAt,
          turnKey: currentTurnKey,
        });
      } else if (localCommand.text) {
        msgs.push({
          key: `${scopedKey}:local-command-output`,
          kind: 'assistant',
          text: localCommand.text,
          occurredAt: ev.createdAt,
        });
      }
      continue;
    }
    if (e.type === 'stream_event') {
      const scope = e.parent_tool_use_id ?? 'main';
      if (e.event?.type === 'message_start') {
        const messageId = e.event.message?.id;
        if (messageId) {
          partialMessages.set(messageId, { actionId: ev.actionId, child, key: `${scopedKey}:partial`, scope, text: '', occurredAt: ev.createdAt });
          activePartialByScope.set(scope, messageId);
        }
      } else if (e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta' && e.event.delta.text) {
        const messageId = activePartialByScope.get(scope);
        const partial = messageId ? partialMessages.get(messageId) : undefined;
        if (partial) partial.text += e.event.delta.text;
      }
      continue;
    }
    if (e.type === 'raw') {
      const t = String((e as { text?: string }).text ?? '').trim();
      if (t) msgs.push({ key: `${scopedKey}:raw`, kind: 'assistant', text: t, occurredAt: ev.createdAt });
      continue;
    }
    if (e.type === 'assistant' || e.type === 'user') {
      const content = normalizeClaudeMessageContent(e.message?.content);
      if (e.type === 'user') {
        const visibleUserText = content.find((part) => {
          if (part.type !== 'text' || !part.text?.trim()) return false;
          return !parseClaudeTaskNotification(part.text) && !parseClaudeSkillInjection(part.text);
        });
        if (visibleUserText) currentTurnKey = `${scopedKey}:turn`;
        if (e.weaconResources?.length) {
          msgs.push({
            key: `${scopedKey}:resources`, kind: 'user', text: '',
            actor: e.weaconActor ?? ev.payload.actor, origin: e.weaconOrigin ?? ev.payload.origin, resources: e.weaconResources, occurredAt: ev.createdAt, turnKey: currentTurnKey,
            native: true, clientMessageIds, nativeMessageIds: [e.uuid, e.weaconMessageId].filter((id): id is string => typeof id === 'string'),
          });
        }
      }
      for (const [contentIndex, c] of content.entries()) {
        const images = extractChatInlineImages(c);
        if (images.length) {
          msgs.push({
            key: `${eventKey}:image:${contentIndex}`,
            kind: 'image',
            images,
            // Claude emits tool results inside a protocol-level `user` event,
            // but their visible ownership is the agent that invoked the tool.
            role: e.type === 'user' && c.type !== 'tool_result' ? 'user' : 'assistant',
            occurredAt: ev.createdAt,
            actor: e.type === 'user' ? e.weaconActor ?? ev.payload.actor : undefined,
            origin: e.type === 'user' ? e.weaconOrigin ?? ev.payload.origin : undefined,
            native: e.type === 'user', clientMessageIds, nativeMessageIds: e.type === 'user' ? [e.uuid, e.weaconMessageId].filter((id): id is string => typeof id === 'string') : [],
          });
        }
        if (c.type === 'text' && c.text?.trim()) {
          if (child) child.activities.push({ key: `${scopedKey}:content:${contentIndex}`, kind: 'text', text: c.text });
          else {
            const taskNotification = parseClaudeTaskNotification(c.text);
            if (taskNotification) {
              const target = taskNotification.toolUseId
                ? subagents.get(taskNotification.toolUseId)
                : undefined;
              if (target) {
                target.status = taskNotification.status === 'completed'
                  ? 'completed'
                  : taskNotification.status === 'interrupted'
                    ? 'interrupted'
                    : 'failed';
                if (taskNotification.result) {
                  target.activities.push({
                    key: `${scopedKey}:notification:${contentIndex}`,
                    kind: 'result',
                    text: taskNotification.result,
                  });
                }
              }
              msgs.push({
                key: `${scopedKey}:content:${contentIndex}`,
                kind: 'assistant',
                text: taskNotification.result,
                occurredAt: ev.createdAt,
              });
              continue;
            }
            const command = parseClaudeCommandMessage(c.text);
            if (command) {
              msgs.push({
                key: `${scopedKey}:content:${contentIndex}`,
                kind: 'command',
                ...command,
                role: e.type === 'user' ? 'user' : 'assistant',
                occurredAt: ev.createdAt,
                turnKey: e.type === 'user' ? currentTurnKey : undefined,
                actor: e.type === 'user' ? e.weaconActor ?? ev.payload.actor : undefined,
            origin: e.type === 'user' ? e.weaconOrigin ?? ev.payload.origin : undefined,
                native: e.type === 'user',
                clientMessageIds,
                nativeMessageIds: e.type === 'user' ? [e.uuid, e.weaconMessageId].filter((id): id is string => typeof id === 'string') : [],
              });
              continue;
            }
            const skill = e.type === 'user' ? parseClaudeSkillInjection(c.text) : null;
            if (skill) {
              const commandIndex = msgs.findLastIndex((message) => (
                message.kind === 'command'
                && message.role === 'user'
                && message.turnKey === currentTurnKey
                && Boolean(claudeSkillCommandPrompt(message, skill))
              ));
              const command = commandIndex === -1 ? null : msgs[commandIndex];
              const matchedCommand = command?.kind === 'command' ? command : null;
              const skillPrompt = matchedCommand
                ? claudeSkillCommandPrompt(matchedCommand, skill)
                : null;
              if (matchedCommand && skillPrompt) {
                msgs[commandIndex] = {
                  ...matchedCommand,
                  kind: 'user',
                  text: skillPrompt.text,
                  skillName: skillPrompt.name,
                  occurredAt: matchedCommand.occurredAt,
                  turnKey: matchedCommand.turnKey,
                };
              }
              msgs.push({
                key: `${scopedKey}:content:${contentIndex}`,
                kind: 'skill',
                ...skill,
                occurredAt: ev.createdAt,
              });
            } else {
              msgs.push({
                key: `${scopedKey}:content:${contentIndex}`,
                kind: e.type === 'user' ? 'user' : 'assistant',
                text: c.text,
                occurredAt: ev.createdAt,
                turnKey: e.type === 'user' ? currentTurnKey : undefined,
                actor: e.type === 'user' ? e.weaconActor ?? ev.payload.actor : undefined,
            origin: e.type === 'user' ? e.weaconOrigin ?? ev.payload.origin : undefined,
                native: e.type === 'user', clientMessageIds, nativeMessageIds: e.type === 'user' ? [e.uuid, e.weaconMessageId].filter((id): id is string => typeof id === 'string') : [],
              });
            }
          }
        } else if (c.type === 'tool_use' && c.name === 'AskUserQuestion' && ev.payload.native) {
          const input = c.input && typeof c.input === 'object' ? c.input as { questions?: AskUserInteraction['questions'] } : {};
          const toolUseId = String(c.id ?? `${eventKey}:${contentIndex}`);
          if (Array.isArray(input.questions)) {
            const existingIndex = interactionIndexesByToolUseId.get(toolUseId);
            if (existingIndex != null) continue;
            const interaction: AskUserInteraction = {
              type: 'ask-user-question',
              requestId: `history:${toolUseId}`,
              toolUseId,
              questions: input.questions,
              createdAt: ev.createdAt,
            };
            interactionIndexes.set(interaction.requestId, msgs.length);
            interactionIndexesByToolUseId.set(toolUseId, msgs.length);
            msgs.push({
              key: `interaction:${interaction.requestId}`,
              kind: 'ask-user',
              interaction,
              status: 'stale',
              occurredAt: ev.createdAt,
            });
          }
        } else if (c.type === 'tool_use') {
          const toolUseId = String(c.id ?? '').trim();
          const name = String(c.name ?? 'tool');
          if ((name === 'Agent' || name === 'Task') && toolUseId) {
            const subagentInput = c.input as { description?: unknown; subagent_type?: unknown } | undefined;
            const subagent: SubagentMessage = {
              key: `${scopedKey}:subagent:${toolUseId}`,
              kind: 'subagent',
              name: String(subagentInput?.description ?? subagentInput?.subagent_type ?? 'Subagent'),
              input: c.input,
              turnKey: currentTurnKey,
              status: 'running',
              activities: [],
              occurredAt: ev.createdAt,
            };
            subagents.set(toolUseId, subagent);
            if (child) child.activities.push({ key: subagent.key, kind: 'subagent', subagent });
            else msgs.push(subagent);
            continue;
          }
          if (child) {
            child.activities.push({
              key: `${scopedKey}:tool:${contentIndex}`,
              kind: 'tool',
              name,
              text: typeof c.input === 'string' ? c.input : JSON.stringify(c.input ?? {}, null, 2),
            });
            continue;
          }
          const activityKey = toolUseId || `${eventKey}:tool:${contentIndex}`;
          const activity = describeClaudeActivity(name, c.input);
          activityIndexes.set(activityKey, msgs.length);
          msgs.push({
            key: activityKey,
            kind: 'activity',
            actionId: ev.actionId,
            toolUseId: toolUseId || undefined,
            category: activity.category as ClaudeActivityCategory,
            title: activity.title,
            summary: activity.summary,
            detail: activity.detail,
            resourcePath: activity.resourcePath,
            status: 'running',
            occurredAt: ev.createdAt,
          });
        } else if (c.type === 'tool_result') {
          const toolUseId = String(c.tool_use_id ?? '').trim();
          const target = subagents.get(toolUseId);
          if (target) {
            if (isClaudeAsyncAgentLaunchResult(c.content)) continue;
            target.status = c.is_error ? 'failed' : 'completed';
            const resultText = claudeToolResultText(c.content);
            if (resultText) target.activities.push({ key: `${scopedKey}:result:${contentIndex}`, kind: 'result', text: resultText });
            continue;
          }
          if (child) {
            child.activities.push({
              key: `${scopedKey}:result:${contentIndex}`,
              kind: 'result',
              text: typeof c.content === 'string' ? c.content : JSON.stringify(c.content ?? '', null, 2),
            });
            continue;
          }
          const interactionIndex = interactionIndexesByToolUseId.get(toolUseId);
          const interaction = interactionIndex == null ? null : msgs[interactionIndex];
          if (interactionIndex != null && interaction?.kind === 'ask-user') {
            const result = resolveClaudeAskUserToolResult(c) as {
              status: 'answered' | 'stale';
              answers?: AskUserAnswers;
            };
            msgs[interactionIndex] = { ...interaction, ...result };
            continue;
          }
          const existingIndex = activityIndexes.get(toolUseId);
          if (existingIndex == null) continue;
          const previous = msgs[existingIndex];
          if (previous.kind !== 'activity') continue;
          msgs[existingIndex] = finishClaudeActivity(previous, c.content, c.is_error === true) as ClaudeActivity;
        }
      }
      const messageId = e.message?.id;
      if (messageId) {
        partialMessages.delete(messageId);
        const scope = e.parent_tool_use_id ?? 'main';
        if (activePartialByScope.get(scope) === messageId) activePartialByScope.delete(scope);
      }
      continue;
    }
    if (e.type === 'result') {
      // A failed result is a fallback until the same dispatched turn sends its terminal callback.
      if (e.is_error) {
        const notice = chatTurnNotice({ error: e.result }, 'Claude Code 对话失败');
        if (ev.payload.native !== true && ev.actionId && failedActionIds.has(ev.actionId)) {
          if (typeof e.result === 'string' && e.result.trim() && notice.kind === 'error') {
            fallbackErrors.set(ev.actionId, [...(fallbackErrors.get(ev.actionId) ?? []), notice.text]);
          }
        } else {
          msgs.push({ key: `${scopedKey}:result-error`, ...notice, occurredAt: ev.createdAt });
        }
      }
    }
    }
  }
  flushPartialMessages();
  for (const [actionId, details] of fallbackErrors) {
    const index = terminalErrorIndexes.get(actionId);
    if (index == null) continue;
    const notice = msgs[index];
    if (notice.kind === 'error') msgs[index] = { ...notice, detail: chatNoticeDetail(notice.text, ...details, notice.detail) };
  }
  return reconcileAcceptedUserMessages(msgs, events);
}

type ClaudeListItem = GroupedChatListItem<ChatMessage>;

export interface ChatPanelProps {
  chatId: string;
  sessionId?: string | null;
  taskId: string;
  chatListTaskId?: string;
  presentation?: 'main' | 'sidebar';
  taskPickerAction?: ReactNode;
  headerRightAction?: ReactNode;
  sideChatAction?: ReactNode;
  devboxName: string;
  taskName: string;
  /** worktree 下的 repo；单仓以 repo 为根，多仓以共享 worktree 为根。 */
  repos: string[];
  initialRunning?: boolean;
  initialRunState?: 'idle' | 'running' | 'stale';
  onRunningChange?: (chatId: string, running: boolean) => void;
  onTitleChange?: (chatId: string, title: string) => void;
  onChatCreated?: (chatId: string) => void;
  onChatSelect?: (chatId: string, taskId?: string) => void;
  /** Requirement-space observers receive a history snapshot with no controls or live stream. */
  readOnly?: boolean;
  historyPreview?: boolean;
  liveReadOnly?: boolean;
  externalSession?: boolean;
  /** Feature-space chats always run at their dedicated chat root. */
  fixedWorkingDirectory?: boolean;
}

export default function ClaudeChatPanel({
  chatId,
  sessionId,
  taskId,
  chatListTaskId = taskId,
  presentation = 'main',
  taskPickerAction,
  headerRightAction,
  sideChatAction,
  devboxName,
  taskName,
  initialRunning = false,
  initialRunState = initialRunning ? 'running' : 'idle',
  onRunningChange,
  onTitleChange,
  onChatCreated,
  onChatSelect,
  readOnly = false,
  historyPreview = false,
  liveReadOnly = false,
  externalSession = false,
  fixedWorkingDirectory = false,
}: ChatPanelProps) {
  const { message } = App.useApp();
  const { user: currentActor } = useTeamSpace();
  const { mode } = useTheme();
  const s = getSemantic(mode);

  const [events, setEvents] = useState<RawChatEvent[]>([]);
  const { groups: agentDispatchGroups, refresh: refreshAgentDispatches } = useAgentChatDispatches(chatId);
  const [historyCheckpoint, setHistoryCheckpoint] = useState<{ chatId: string; cursor: number } | null>(null);
  const [readableChatId, setReadableChatId] = useState<string | null>(null);
  const [previewThroughId, setPreviewThroughId] = useState(0);
  const [previewHistoryError, setPreviewHistoryError] = useState<string | null>(null);
  useReadChatCompletions(readableChatId === chatId ? chatId : null, historyPreview ? previewThroughId : undefined);
  const [historyRefreshVersion, setHistoryRefreshVersion] = useState(0);
  const retryHistory = () => setHistoryRefreshVersion((version) => version + 1);
  const previewSessionId = historyPreview ? sessionId : null;
  const [externalHistoryError, setExternalHistoryError] = useState<string | null>(null);
  const [collaborationPrompt, setCollaborationPrompt] = useState<string | null>(null);
  const [pendingUser, setPendingUser] = useState<PendingUserMessage[]>([]); // 本地已发、等正式 user event 的气泡
  const { items: messageQueue, pending: pendingQueue, forgetPending, refresh: refreshMessageQueue, enqueue: enqueueMessage, remove: removeQueuedMessage, retry: retryQueuedMessage } = usePersistentChatMessageQueue<QueuedChatMessage>(chatId, !externalSession);
  const [loading, setLoading] = useState(false);
  const [searchHistoryState, setSearchHistoryState] = useState<ChatSearchHistoryState>('loading'); // 历史加载
  const [running, setRunning] = useState(initialRunning); // 有一轮对话在跑（started→chat-done 间）
  const [responseReady, setResponseReady] = useState(false);
  const [backgroundTasks, setBackgroundTasks] = useState<ClaudeBackgroundTask[]>([]);
  const [stale, setStale] = useState(initialRunState === 'stale');
  const [stopping, setStopping] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const {
    input,
    setInput,
    selectedResources,
    setSelectedResources,
    selectedMentions,
    setSelectedMentions,
    collaborationTarget,
    setCollaborationTarget,
    clearMatchingDraft,
    legacyCollaborationDraft,
    hydrated: draftHydrated,
  } = useChatComposerDraft(taskId, chatId);
  const userReferences = useChatUserReferences(chatId, selectedMentions, draftHydrated && !readOnly, setSelectedMentions);
  const hasUserReferences = selectedMentions.some((mention) => mention.kind === 'user');
  const hasAgentReferences = selectedMentions.some((mention) => mention.kind === 'agent');
  const hasDevboxTarget = selectedMentions.some((mention) => Boolean(devboxMentionRange(input, mention)));
  const createsDevboxChat = isDevboxCreateDraft(input, selectedMentions);
  const devboxAvailable = !readOnly && !externalSession && presentation !== 'sidebar';
  useEffect(() => {
    if (legacyCollaborationDraft) message.warning('旧版跨用户协同草稿已清除，请重新 @ 用户引用当前需求会话');
  }, [legacyCollaborationDraft, message]);
  const [caret, setCaret] = useState(0);
  const [commands, setCommands] = useState<ComposerCommand[]>(CLAUDE_FALLBACK_COMMANDS.filter((command) => presentation === 'main' || !['new', 'fork'].includes(command.name)));
  const [models, setModels] = useState<ComposerModel[]>([]);
  const [composerCapabilitiesReady, setComposerCapabilitiesReady] = useState(false);
  const [currentModel, setCurrentModel] = useState('default');
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('fullAccess');
  // Claude Code generally supports native image input. Keep attachments available
  // while the slower Composer capability discovery runs; an incompatible Agent
  // will reject the turn through the existing send error path.
  const supportsImages = true;
  const { cwdPath: rememberedCwdPath, setCwdPath, rememberWorkingDirectory, hydrated: cwdHydrated } = useTaskWorkingDirectory(taskId);
  const [directoryReadyChatId, setDirectoryReadyChatId] = useState<string | null>(null);
  const cwdPath = fixedWorkingDirectory ? '.' : rememberedCwdPath;
  // Chat cwdPath is always rooted at task/worktree; a repo is explicit in cwdPath.
  const cwdRepo = undefined;
  const { effort: currentEffort, efforts, saving: effortSaving, context: effortContext, hydrate: hydrateEffort, save: saveEffort } = useClaudeEffort(chatId, cwdPath);
  const [effortSelectorRequest, setEffortSelectorRequest] = useState({ context: effortContext, sequence: 0 });
  const [sessionInitialized, setSessionInitialized] = useState(false);
  const [mentionItems, setMentionItems] = useState<MentionItem[]>([]);
  const [composerReady, setComposerReady] = useState(false);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [menuActivatedChatId, setMenuActivatedChatId] = useState<string | null>(null);
  const [activeOption, setActiveOption] = useState(0);
  const [activeCategory, setActiveCategory] = useState<ComposerCategory>('skill');
  const resourceUpload = useChatResourceUpload({
    chatId,
    resources: selectedResources,
    onChange: setSelectedResources,
    disabled: Boolean(collaborationTarget),
  });
  const { onPaste: handleImagePaste } = useChatImagePaste({
    uploadFiles: resourceUpload.uploadFiles,
    supported: supportsImages,
    disabled: Boolean(collaborationTarget),
  });
  const resourceDrop = useChatResourceDrop({
    uploadFiles: resourceUpload.uploadFiles,
    disabled: Boolean(collaborationTarget) || resourceUpload.uploading,
  });
  const textareaRef = useRef<InputRef>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const startupRecovery = useClaudeStartupRecovery({
    taskId, chatId, enabled: draftHydrated && !readOnly && !externalSession,
    events, items: messageQueue, remove: removeQueuedMessage,
    draft: { input, resources: selectedResources, mentions: selectedMentions, collaborationTarget },
    apply: (draft) => {
      setInput(draft.input);
      setCaret(draft.input.length);
      setSelectedResources(draft.resources);
      setSelectedMentions(draft.mentions);
      setCollaborationTarget(draft.collaborationTarget);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    },
    notify: (text) => { message.error(text); },
  });
  const menuRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<ComposerChatTreeHandle>(null);
  const [treeActiveId, setTreeActiveId] = useState<string>();
  const receivedOrder = useRef(0);
  const historyLoaded = useRef(false);
  const generatedTitleReceived = useRef(false);
  const contextRefreshedChatId = useRef<string | null>(null);
  const previousInitialRunning = useRef(initialRunning);
  const historyReconcileFloor = useRef(0);
  const nativeHistoryBusy = useRef(false);
  const historyRefreshPending = useRef(false);
  const reconcileHistory = useCallback(() => {
    // A stream can open while the foreground history refresh is still running.
    if (nativeHistoryBusy.current) {
      historyRefreshPending.current = true;
      return;
    }
    historyReconcileFloor.current = receivedOrder.current;
    setHistoryRefreshVersion((version) => version + 1);
  }, []);
  const externalStreamRecovery = useExternalSessionRefresh(chatId, externalSession, () => nativeHistoryBusy.current, reconcileHistory);
  const retryDraft = useRef<{ key: string; requestId: string } | null>(null);
  const queueDispatching = useRef<string | null>(null);
  const queueDispatchBlocked = useRef(false);
  const mentionWasOpen = useRef(false);

  useEffect(() => {
    generatedTitleReceived.current = false;
    historyRefreshPending.current = false;
    setMenuActivatedChatId(null);
    setResponseReady(false);
    setBackgroundTasks([]);
  }, [chatId]);

  useEffect(() => {
    const handleAddPath = (event: Event) => {
      const detail = (event as CustomEvent<AddPathToChatRequest>).detail;
      if (readOnly || presentation === 'sidebar' || detail.taskId !== taskId) return;
      const token = `@${detail.path}`;
      setInput((current) => current ? `${current.trimEnd()} ${token} ` : `${token} `);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    };
    window.addEventListener(ADD_PATH_TO_CHAT_EVENT, handleAddPath);
    return () => window.removeEventListener(ADD_PATH_TO_CHAT_EVENT, handleAddPath);
  }, [presentation, readOnly, setInput, taskId]);

  // 对话面板出现或切换 session 后，输入框立即接管焦点，并把光标放到草稿末尾。
  useEffect(() => {
    if (readOnly) return;
    const frame = window.requestAnimationFrame(() => {
      const textarea = textareaRef.current?.nativeElement as HTMLTextAreaElement | undefined;
      if (!textarea) return;
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
      setCaret(end);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [chatId, readOnly]);

  useEffect(() => {
    if (readOnly) return;
    if (!cwdHydrated) return;
    let cancelled = false;
    const effortRevision = effortContext.revision;
    void (async () => {
      const params = new URLSearchParams({ cwdRepo: cwdRepo ?? '', cwdPath });
      try {
        params.set('core', '1');
        const coreRes = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/composer?${params}`), { cache: 'no-store' });
        const core = await coreRes.json();
        if (!core.ok) throw new Error(core.error || 'Composer 初始化失败');
        if (!cancelled) {
          const savedPermissionMode = String(
            core.settings?.claudePermissionMode
            ?? (core.settings?.collaborationMode === 'plan' ? 'plan' : 'fullAccess'),
          );
          setPermissionMode(CLAUDE_PERMISSION_MODES.includes(savedPermissionMode as ClaudePermissionMode)
            ? savedPermissionMode as ClaudePermissionMode
            : 'fullAccess');
          if (typeof core.settings?.cwdPath === 'string') setCwdPath(core.settings.cwdPath);
          setSessionInitialized(core.sessionInitialized === true);
        }
      } catch {
        // Sending remains available with the local cwd and conservative defaults.
      } finally {
        if (!cancelled) setComposerReady(true);
      }

      try {
        params.delete('core');
        const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/composer?${params}`), { cache: 'no-store' });
        const json = await res.json();
        if (!json.ok) throw new Error(json.error || 'Composer 能力加载失败');
        if (!cancelled) {
          setCommands((json.commands?.length ? stripCompactCommand(json.commands) : CLAUDE_FALLBACK_COMMANDS).filter((command: ComposerCommand) => presentation === 'main' || !['new', 'fork'].includes(command.name)));
          setModels(Array.isArray(json.models) ? json.models : []);
          setCurrentModel(typeof json.currentModel === 'string' ? json.currentModel : 'default');
          hydrateEffort(json, effortRevision);
          const savedPermissionMode = String(
            json.settings?.claudePermissionMode
            ?? (json.settings?.collaborationMode === 'plan' ? 'plan' : 'fullAccess'),
          );
          setPermissionMode(CLAUDE_PERMISSION_MODES.includes(savedPermissionMode as ClaudePermissionMode)
            ? savedPermissionMode as ClaudePermissionMode
            : 'fullAccess');
          if (typeof json.settings?.cwdPath === 'string') setCwdPath(json.settings.cwdPath);
          setSessionInitialized(json.sessionInitialized === true);
        }
      } catch {
        // Old agents retain basic chat plus the conservative built-in command list.
      } finally {
        if (!cancelled) setComposerCapabilitiesReady(true);
      }
    })();
    return () => { cancelled = true; };
  }, [presentation, chatId, cwdHydrated, cwdPath, cwdRepo, readOnly, setCwdPath, effortContext, hydrateEffort]);

  const trigger = useMemo(() => composerTrigger(input, caret), [caret, input]);
  useEffect(() => {
    if (readOnly) return;
    if (!composerReady || trigger?.type !== 'mention' || activeCategory === 'chat' || activeCategory === 'user' || activeCategory === 'devbox' || activeCategory === 'skill') {
      setMentionItems([]);
      setMentionLoading(false);
      return;
    }
    const controller = new AbortController();
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const params = new URLSearchParams({ q: trigger.query, cwdRepo: cwdRepo ?? '', cwdPath, taskId: chatListTaskId, kinds: activeCategory });
          const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/mentions?${params}`), { signal: controller.signal, cache: 'no-store' });
          const json = await res.json();
          if (!controller.signal.aborted) setMentionItems(json.ok ? json.items ?? [] : []);
        } catch {
          // A newer keystroke aborts stale searches.
        } finally {
          if (!controller.signal.aborted) setMentionLoading(false);
        }
      })();
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeCategory, chatId, chatListTaskId, composerReady, cwdPath, cwdRepo, readOnly, trigger]);

  const composerOptions = useMemo<ComposerOption[]>(() => {
    if (trigger?.type === 'mention') {
      const skillItems: MentionItem[] = rankSkills(
        commands.filter((command) => command.source === 'skill' || command.source === 'plugin'),
        trigger.query,
      )
        .map((command) => ({
          kind: 'skill',
          id: `skill:${command.name}`,
          label: command.name,
          name: command.name,
          description: command.description,
          origin: command.origin,
          source: command.source,
        }));
      return [...mentionItems, ...skillItems]
        .filter((mention) => mention.kind === activeCategory)
        .sort(compareComposerMentionGroups)
        .map((mention) => ({ key: `mention:${mention.id}`, type: 'mention' as const, mention }));
    }
    if (trigger?.type === 'slash') {
      return commands
        .filter((command) => fuzzyMatch(command.name, trigger.query))
        .sort(compareComposerCommands)
        .map((command) => ({ key: `command:${command.name}`, type: 'command', command }));
    }
    if (trigger?.type === 'model') {
      return models
        .filter((model) => `${model.displayName ?? ''} ${model.id}`.toLocaleLowerCase().includes(trigger.query))
        .map((model) => ({ key: `model:${model.id}`, type: 'model' as const, model }));
    }
    return [];
  }, [activeCategory, commands, mentionItems, models, trigger]);
  const treeVisible = trigger?.type === 'mention'
    && (activeCategory === 'chat' || activeCategory === 'user' || (devboxAvailable && activeCategory === 'devbox'));
  const ReferenceTree = activeCategory === 'user' ? ComposerUserTree : ComposerChatTree;
  const menuVisible = draftHydrated && menuActivatedChatId === chatId && Boolean(trigger) && !menuDismissed;

  useEffect(() => setActiveOption(0), [activeCategory, input, composerOptions.length]);
  useEffect(() => {
    const mentionOpen = trigger?.type === 'mention';
    if (mentionOpen && !mentionWasOpen.current) setActiveCategory('skill');
    mentionWasOpen.current = mentionOpen;
  }, [trigger]);
  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeOption}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeCategory, activeOption]);

  const replaceTrigger = useCallback((value: string) => {
    if (!trigger) return;
    const { text: next, caret: nextCaret } = replaceComposerTrigger(input, trigger, value);
    setInput(next);
    setCaret(nextCaret);
    setMenuDismissed(true);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      const textarea = textareaRef.current?.nativeElement as HTMLTextAreaElement | undefined;
      textarea?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [input, trigger]);

  const runModelCommand = useCallback(async (model: string) => {
    try {
      const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/command`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'model', args: { model }, cwdRepo, cwdPath }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '/model 执行失败');
      const selected = typeof json.result?.model === 'string' ? json.result.model : model;
      setCurrentModel(selected);
      message.success(selected === 'default' ? '已恢复 Claude 默认模型' : `Claude 模型已切换为 ${selected}`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [chatId, cwdPath, cwdRepo, message]);

  const runPermissionModeCommand = useCallback(async (mode?: ClaudePermissionMode) => {
    try {
      const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/command`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          command: mode ? 'permission-mode' : 'plan',
          args: mode ? { mode } : undefined,
          cwdRepo,
          cwdPath,
        }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '权限模式切换失败');
      const nextMode = json.settings?.claudePermissionMode as ClaudePermissionMode | undefined;
      if (!nextMode || !CLAUDE_PERMISSION_MODES.includes(nextMode)) throw new Error('服务端未返回有效的权限模式');
      setPermissionMode(nextMode);
      message.success(`已切换到${CLAUDE_PERMISSION_MODE_META[nextMode].label}`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [chatId, cwdPath, cwdRepo, message]);

  const runCompactCommand = useCallback(async () => {
    if (compacting || running) return;
    setCompacting(true);
    try {
      const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/command`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'compact', cwdRepo, cwdPath }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '压缩上下文失败');
      message.success('已开始压缩上下文');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      // 关键：本地态仅覆盖"点击→HTTP 返回"这个短窗口，之后交给 events 推出的
      // running / compactionActive 接管。否则事件流断连或 chat-failed 时本地态
      // 会永远挂着导致按钮一直转圈。
      setCompacting(false);
    }
  }, [chatId, compacting, cwdPath, cwdRepo, message, running]);

  const selectOption = useCallback((option: ComposerOption) => {
    if (option.type === 'model') {
      replaceTrigger('');
      void runModelCommand(option.model.id);
      return;
    }
    if (option.type === 'command') {
      if (option.command.name === 'plan') {
        replaceTrigger('');
        void runPermissionModeCommand();
        return;
      }
      if (option.command.name === 'model') {
        replaceTrigger('/model ');
        setMenuDismissed(false);
        return;
      }
      if (option.command.name === 'effort') {
        if (!efforts.length && currentEffort === 'default') { message.info('当前会话暂不支持调整推理强度，请检查 Agent 和 Claude Code 版本'); return; }
        replaceTrigger('');
        setMenuDismissed(true);
        setEffortSelectorRequest((value) => ({ context: effortContext, sequence: value.sequence + 1 }));
        return;
      }
      replaceTrigger(`/${option.command.name} `);
      return;
    }
    if (option.mention.enabled === false) return;
    if (option.mention.kind === 'agent' && option.mention.agentConfigId) {
      const token = agentMentionToken(option.mention);
      replaceTrigger(`${token} `);
      setSelectedMentions((current) => [...current.filter((mention) => mention.token !== token), {
        kind: 'agent', agentConfigId: option.mention.agentConfigId, agentScope: option.mention.agentScope,
        teamId: option.mention.teamId, label: option.mention.label, token,
      }]);
      return;
    }
    if (option.mention.kind === 'skill' && option.mention.name) {
      replaceTrigger(`/${option.mention.name} `);
      return;
    }
    if (option.mention.kind === 'chat' && option.mention.chatId) {
      if (option.mention.chatId === chatId) { message.info(SELF_CHAT_REFERENCE_ERROR); return; }
      const token = `@chat:${option.mention.chatId}`;
      replaceTrigger(`${token} `);
      setSelectedMentions((current) => [
        ...current.filter((mention) => mention.token !== token),
        { kind: 'chat', chatId: option.mention.chatId, label: option.mention.label, token },
      ]);
      return;
    }
    if (option.mention.kind === 'user' && option.mention.userId) {
      const token = `@user:${option.mention.userId}`;
      replaceTrigger(`${token} `);
      setSelectedMentions((current) => [
        ...current.filter((mention) => mention.token !== token),
        { kind: 'user', userId: option.mention.userId, label: option.mention.label, token },
      ]);
      void userReferences.prepare(option.mention.userId);
    }
  }, [chatId, currentEffort, effortContext, efforts.length, message, replaceTrigger, runModelCommand, runPermissionModeCommand, setSelectedMentions, userReferences.prepare]);

  const selectDevboxTarget = useCallback((target: DevboxTargetMention) => {
    if (!trigger) return;
    const next = insertDevboxTarget(input, trigger, target, selectedMentions);
    setInput(next.text);
    setCaret(next.caret);
    setSelectedMentions(next.mentions);
    setMenuDismissed(true);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current?.nativeElement as HTMLTextAreaElement | undefined;
      textarea?.focus();
      textarea?.setSelectionRange(next.caret, next.caret);
    });
  }, [input, selectedMentions, setInput, setSelectedMentions, trigger]);

  const handleComposerPaste = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = replacePastedTaskChatUrl({
      input,
      selectionStart: event.currentTarget.selectionStart,
      selectionEnd: event.currentTarget.selectionEnd,
      pastedText: event.clipboardData.getData('text/plain'),
    });
    if (!pasted) {
      handleImagePaste(event);
      return;
    }
    event.preventDefault();
    if (pasted.chatId === chatId) { message.info(SELF_CHAT_REFERENCE_ERROR); return; }
    setInput(pasted.nextInput);
    setCaret(pasted.nextCaret);
    setMenuDismissed(true);
    setSelectedMentions((current) => [
      ...current.filter((mention) => mention.token !== pasted.token),
      { kind: 'chat', chatId: pasted.chatId, label: pasted.chatId, token: pasted.token },
    ]);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current?.nativeElement as HTMLTextAreaElement | undefined;
      textarea?.focus();
      textarea?.setSelectionRange(pasted.nextCaret, pasted.nextCaret);
    });
  }, [chatId, handleImagePaste, input, message, setSelectedMentions]);

  const changeWorkingDirectory = useCallback((nextPath: string, reason?: 'missing-directory') => {
    rememberWorkingDirectory(nextPath);
    setMentionItems([]);
    setSelectedMentions((current) => reason === 'missing-directory'
      ? current.filter(({ kind }) => kind !== 'file' && kind !== 'skill')
      : current.filter(({ kind }) => kind === 'devbox'));
    setMenuDismissed(false);
  }, [rememberWorkingDirectory, setSelectedMentions]);

  // 父层轮询可能在面板打开期间修正运行态；终态同时触发原生历史对账。
  useEffect(() => {
    const finishedSinceLastSync = previousInitialRunning.current && !initialRunning;
    previousInitialRunning.current = initialRunning;
    setRunning(initialRunning);
    setStale(initialRunState === 'stale');
    if (!initialRunning) {
      setStopping(false);
      setResponseReady(false);
      setBackgroundTasks([]);
    }
    // SSE is intentionally ephemeral. If mobile networking, backgrounding or a
    // platform process switch dropped the terminal events, the 5s task poll is
    // our durable signal that the turn finished. Reconcile from native JSONL.
    if (finishedSinceLastSync) {
      historyReconcileFloor.current = receivedOrder.current;
      setHistoryRefreshVersion((version) => version + 1);
    }
  }, [initialRunState, initialRunning]);

  const hasLiveStream = !readOnly || liveReadOnly;
  useEffect(() => {
    if (hasLiveStream || externalSession) return;
    // Read-only history without an SSE subscription still refreshes on return.
    const reconcileWhenVisible = () => {
      if (document.visibilityState === 'visible') reconcileHistory();
    };
    document.addEventListener('visibilitychange', reconcileWhenVisible);
    window.addEventListener('pageshow', reconcileWhenVisible);
    return () => {
      document.removeEventListener('visibilitychange', reconcileWhenVisible);
      window.removeEventListener('pageshow', reconcileWhenVisible);
    };
  }, [hasLiveStream, externalSession, reconcileHistory]);

  // 进入 chat：回填历史。切 chat 时清空重来；运行态变化不应清空对话。
  useEffect(() => {
    let cancelled = false;
    const previewRequest = historyPreview ? new AbortController() : null;
    const initialLoad = !historyLoaded.current;
    const reconcileFloor = historyReconcileFloor.current;
    nativeHistoryBusy.current = true;
    if (historyPreview) setPreviewThroughId(0);
    if (initialLoad || historyPreview) setLoading(true);
    if (initialLoad) {
      receivedOrder.current = 0;
      setEvents([]);
      setHistoryCheckpoint(null);
      setPendingUser([]);
      queueDispatchBlocked.current = false;
      setSearchHistoryState('loading');
    }
    (async () => {
      try {
        const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/history${historyPreview ? '?completionWatermark=1' : ''}`), {
          cache: 'no-store', signal: previewRequest?.signal,
        });
        const json = await res.json();
        if (!res.ok || !json.ok) throw new Error(json.error || '历史加载失败');
        if (historyPreview && chatHistoryPreviewUnavailable(json, previewSessionId)) throw new Error('暂时无法读取会话历史');
        if (externalSession && !cancelled) setExternalHistoryError(null);
        if (cancelled) return;
        setSearchHistoryState(json.historySource === 'callbacks' && json.events?.length ? 'partial' : 'ready');
        setReadableChatId(chatId);
        setCollaborationPrompt(typeof json.collaborationPrompt === 'string' ? json.collaborationPrompt : null);
        const raw = (json.events ?? []) as Array<{
          id?: number;
          action_id?: string;
          type: string;
          payload: unknown;
          created_at?: string;
        }>;
        const history = raw.map((row) => ({
          callbackId: row.id,
          actionId: row.action_id,
          createdAt: row.created_at,
          receivedOrder: receivedOrder.current++,
          stage: row.type,
          payload: (row.payload ?? {}) as RawChatEvent['payload'],
        }));
        const historyMessages = reduceEvents(history);
        if (historyPreview) {
          setPreviewHistoryError(null);
          setPreviewThroughId(chatHistoryPreviewThroughId(json, historyMessages, history));
        }
        // Initial load may overlap the first live events, so merge. A later
        // reconciliation happens after a durable terminal/foreground signal;
        // replace the ephemeral SSE view with the complete native snapshot,
        // retaining a local submission until history advances by one user turn.
        setEvents((current) => {
          if (historyPreview) return history;
          if (initialLoad) return mergeEvents(current, history);
          if (history.length === 0) return current;
          const localSubmissions = current.filter((event) => (
            event.stage === 'started'
            && event.payload.localSubmission === true
            && !confirmedPendingUser({ requestId: event.payload.messageId ?? event.actionId, baselineUserCount: event.payload.baselineUserCount, mentions: event.payload.mentions }, historyMessages)
          ));
          const liveSinceReconcile = current.filter((event) => event.receivedOrder >= reconcileFloor);
          const acceptedMessages = current.filter((event) => event.stage === 'message-accepted');
          return mergeEvents(history, [...localSubmissions, ...acceptedMessages, ...liveSinceReconcile]);
        });
        if (!initialLoad && history.length > 0) {
          setPendingUser((current) => reconcilePendingUsers(current, historyMessages));
        }
        if (initialLoad) {
          const cursor = Number(json.callbackCursor ?? 0);
          setHistoryCheckpoint({ chatId, cursor: Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0 });
        }
      } catch (err) {
        if (!cancelled && externalSession) setExternalHistoryError(err instanceof Error ? err.message : '来源设备或原生会话暂不可用');
        if (!cancelled && historyPreview) {
          setPreviewHistoryError(err instanceof Error ? err.message : '历史加载失败');
          setSearchHistoryState('error');
        } else if (!cancelled && initialLoad) {
          setSearchHistoryState('error');
          message.error(err instanceof Error ? err.message : String(err));
          setHistoryCheckpoint({ chatId, cursor: 0 });
        }
      } finally {
        if (!cancelled) {
          nativeHistoryBusy.current = false;
          if (initialLoad || historyPreview) {
            historyLoaded.current = true;
            setLoading(false);
          }
          if (historyRefreshPending.current) {
            historyRefreshPending.current = false;
            reconcileHistory();
          }
        }
      }
    })();
    return () => {
      cancelled = true;
      previewRequest?.abort();
    };
  }, [chatId, externalSession, historyPreview, historyRefreshVersion, message, previewSessionId, reconcileHistory]);

  // History remains the fast path. Once it has rendered, silently ask the
  // owning DevBox for a fresh provider-owned /context snapshot. This request
  // never blocks the transcript and failures intentionally have no UI toast.
  useEffect(() => {
    if (externalSession) return;
    if (historyCheckpoint?.chatId !== chatId || contextRefreshedChatId.current === chatId) return;
    contextRefreshedChatId.current = chatId;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/context`), {
          method: 'POST',
          cache: 'no-store',
        });
        const body = await response.json();
        if (cancelled || !body.ok || !body.refreshed || !body.context_window) return;
        const event: RawChatEvent = {
          actionId: `context-refresh:${chatId}`,
          receivedOrder: receivedOrder.current++,
          stage: 'progress',
          payload: {
            sessionId: body.sessionId,
            event: { type: 'weacon_context', context_window: body.context_window },
          },
        };
        setEvents((current) => mergeEvents(current, [event]));
      } catch {
        // Context is supplementary; cached history remains usable when refresh fails.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chatId, externalSession, historyCheckpoint]);

  const messages = useMemo(() => reduceEvents(events), [events]);
  const compactionActive = useMemo(() => {
    // Track the last 'status:compacting' -> null pair inside stream events. CLI emits
    // { type:'system', subtype:'status', status:'compacting' } when it enters the
    // compact handler and { subtype:'status', status:null, compact_result: ... } when
    // it leaves; the interval in between is what we surface as "正在压缩上下文…".
    let active = false;
    for (const ev of events) {
      if (ev.stage === 'chat-done' || ev.stage === 'chat-failed') {
        active = false;
        continue;
      }
      const stream = Array.isArray(ev.payload.events)
        ? ev.payload.events
        : ev.payload.event ? [ev.payload.event] : [];
      for (const e of stream) {
        if (!e || typeof e !== 'object') continue;
        if ((e as StreamJsonEvent).type === 'system' && (e as { subtype?: string }).subtype === 'status') {
          const status = (e as { status?: string | null }).status;
          if (status === 'compacting') active = true;
          else if (status === null || status === undefined) active = false;
        }
      }
    }
    return active;
  }, [events]);
  // Surface CLI compact failures as a toast. CLI reports failures via a normal
  // chat-done exit (code 0) with a `compact_result:'failed'` status event, so
  // there's no chat-failed to bubble the error otherwise. On chat switch we seed
  // the sentinel with whatever is already in history so historical failures
  // don't re-notify, but a live failure that arrives while we're viewing the
  // chat still fires.
  const lastReportedCompactFailureKey = useRef<string | null>(null);
  const compactFailureSeededChatId = useRef<string | null>(null);
  useEffect(() => {
    const scanFailure = (): { key: string; error: string } | null => {
      let latest: { key: string; error: string } | null = null;
      for (const ev of events) {
        const stream = Array.isArray(ev.payload.events)
          ? ev.payload.events
          : ev.payload.event ? [ev.payload.event] : [];
        for (const e of stream) {
          if (!e || typeof e !== 'object') continue;
          const record = e as { type?: string; subtype?: string; compact_result?: string; compact_error?: string; uuid?: string };
          if (record.type === 'system' && record.subtype === 'status' && record.compact_result === 'failed') {
            const key = record.uuid ?? `${ev.receivedOrder}:${ev.actionId ?? ''}`;
            latest = { key, error: record.compact_error ?? '压缩失败' };
          }
        }
      }
      return latest;
    };
    if (compactFailureSeededChatId.current !== chatId) {
      compactFailureSeededChatId.current = chatId;
      lastReportedCompactFailureKey.current = scanFailure()?.key ?? null;
      return;
    }
    const latestFailure = scanFailure();
    if (!latestFailure) return;
    if (lastReportedCompactFailureKey.current !== latestFailure.key) {
      lastReportedCompactFailureKey.current = latestFailure.key;
      message.info(`压缩上下文未完成：${latestFailure.error}`);
    }
  }, [chatId, events, message]);
  const latestAssistantMessageKey = useMemo(
    () => [...messages].reverse().find((item) => item.kind === 'assistant')?.key,
    [messages],
  );
  const workingDirectoryLocked = fixedWorkingDirectory || sessionInitialized || messages.length > 0 || pendingUser.length > 0;
  const workingDirectoryReady = cwdHydrated && (workingDirectoryLocked || directoryReadyChatId === chatId);
  const awaitingUser = messages.some((item) => item.kind === 'ask-user' && item.status === 'pending');

  // AskUserQuestion progress is intentionally not stored by Platform. While a
  // turn is running without an interactive card, reconcile the Agent's small
  // pending-interaction snapshot repeatedly. This covers an interaction-request
  // lost during an SSE reconnect or delivered to another Platform process.
  const interaction = useChatInteraction(chatId,
    !readOnly && historyCheckpoint?.chatId === chatId && running && !awaitingUser);
  useEffect(() => {
    const body = interaction.snapshot;
    if (!body?.ok || readOnly || !running || awaitingUser) return;
    if (typeof body.turnActive === 'boolean') {
      setResponseReady(body.turnActive && body.phase === 'background');
      setBackgroundTasks(body.turnActive ? normalizeClaudeBackgroundTasks(body.backgroundTasks) : []);
    }
    if (!body.active || !body.pending) return;
    const event: RawChatEvent = {
      actionId: `interaction-state:${body.pending.requestId}`,
      receivedOrder: receivedOrder.current++,
      stage: 'interaction-request',
      payload: { interaction: body.pending },
    };
    setEvents((current) => mergeEvents(current, [event]));
  }, [awaitingUser, interaction.snapshot, readOnly, running]);

  // 实时：订阅 SSE。每条事件追加进 events；chat-done/chat-failed 结束 running。
  const { recovery: chatStreamRecovery } = usePageEventSource(
    hasLiveStream && historyCheckpoint?.chatId === chatId
      ? withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/stream?after=${historyCheckpoint.cursor}`)
      : null,
    (messageEvent) => {
      try {
        const raw = JSON.parse(messageEvent.data) as Omit<RawChatEvent, 'receivedOrder'>;
        if (raw.stage === 'sharing-changed') {
          notifyChatSharingChanged(chatId);
          return;
        }
        if (raw.stage === 'chat-title-updated') {
          const title = raw.payload && typeof raw.payload === 'object' && 'title' in raw.payload
            ? String(raw.payload.title ?? '').trim() : '';
          if (title) {
            generatedTitleReceived.current = true;
            onTitleChange?.(chatId, title);
          }
          return;
        }
        const ev: RawChatEvent = { ...raw, receivedOrder: receivedOrder.current++ };
        startupRecovery.observe(ev);
        setEvents((current) => mergeEvents(current, [ev]));
        if (ev.stage === 'started') {
          setRunning(true);
          setStale(false);
          setResponseReady(false);
          setBackgroundTasks([]);
          onRunningChange?.(chatId, true);
          setPendingUser((current) => acknowledgePendingUser(current, ev.actionId, ev.payload));
        } else if (ev.stage === 'response-ready') {
          setResponseReady(true);
          setBackgroundTasks(normalizeClaudeBackgroundTasks(ev.payload.backgroundTasks));
        } else if (ev.stage === 'response-resumed') {
          setResponseReady(false);
          setBackgroundTasks(normalizeClaudeBackgroundTasks(ev.payload.backgroundTasks));
        } else if (ev.stage === 'chat-done' || ev.stage === 'chat-failed') {
          setRunning(false);
          setStale(false);
          setStopping(false);
          setResponseReady(false);
          setBackgroundTasks([]);
          onRunningChange?.(chatId, false);
          if (ev.stage === 'chat-failed') {
            setPendingUser((current) => failPendingUser(current, ev.actionId));
            if (ev.payload.inputNotDelivered === true && ev.payload.sessionExists === false) setSessionInitialized(false);
          }
          // SSE is ephemeral. Keep the optimistic prompt visible until native
          // history actually contains it, then reconcile immediately.
          historyRefreshPending.current = false;
          historyReconcileFloor.current = receivedOrder.current;
          setHistoryRefreshVersion((version) => version + 1);
        }
      } catch {
        /* 非 JSON（注释心跳等）忽略 */
      }
    },
    reconcileHistory,
  );

  const timelineMessages = useMemo(() => mergeAgentDispatchMessages<ChatMessage>(messages, agentDispatchGroups, (group) => ({
    key: `agent-dispatch:${group.messageId}`, kind: 'user', text: group.prompt, actionId: group.messageId, occurredAt: group.occurredAt, resources: group.resources, actor: group.actor,
  })), [messages, agentDispatchGroups]);
  const queueFeedback = useMemo(() => projectChatQueueFeedback(messageQueue, pendingQueue, timelineMessages), [messageQueue, pendingQueue, timelineMessages]);
  useEffect(() => { forgetPending(queueFeedback.confirmedIds); }, [forgetPending, queueFeedback.confirmedIds]);
  useEffect(() => {
    if (!queueFeedback.completedSubmissionId) return;
    setHistoryRefreshVersion((version) => version + 1);
    void refreshAgentDispatches();
  }, [queueFeedback.completedSubmissionId, refreshAgentDispatches]);
  const collaborationQuery = collaborationPrompt && !messages.some((item) => item.kind === 'user')
    ? collaborationPrompt
    : null;
  const listItems = useMemo<ClaudeListItem[]>(() => groupChatOperations<ChatMessage>([
    ...(collaborationQuery ? [{
      key: 'collaboration:initial-query',
      type: 'message' as const,
      message: { key: 'collaboration:initial-query', kind: 'user' as const, text: collaborationQuery },
    }] : []),
    ...timelineMessages.map((item) => ({
      key: item.key,
      type: 'message' as const,
      pending: item.kind === 'user'
        && Boolean(item.actionId)
        && pendingUser.some((pending) => pending.requestId === item.actionId && pending.status === 'sending'),
      message: item,
    })),
    ...queueFeedback.timelinePending.map(({ id, text, resources, mentions, completed }) => ({
      key: `queued-user:${id}`, type: 'message' as const, pending: !completed,
      message: { key: `queued-user:${id}`, kind: 'user' as const, text, resources, mentions, actor: currentActor ?? undefined },
    })),
    ...(running && !stale && !awaitingUser && !responseReady ? [{ key: 'status:running', type: 'running' as const }] : []),
  ]), [awaitingUser, collaborationQuery, currentActor, timelineMessages, pendingUser, queueFeedback.timelinePending, responseReady, running, stale]);
  const { expandedOperationKeys, toggleOperationGroup } = useChatOperationExpansion(chatId);
  const historyEntries = useMemo(() => buildChatHistoryEntries(listItems, running), [listItems, running]);
  const userDrafts = useMemo(
    () => messages.filter((item): item is Extract<ChatMessage, { kind: 'user' }> => item.kind === 'user' && Boolean(item.text))
      .map((item) => restoreDevboxTargetDraft(item.text, item.mentions)),
    [messages],
  );
  const userQueries = useMemo(() => userDrafts.map((draft) => draft.text), [userDrafts]);
  const latestUserMessage = useMemo(
    () => messages.findLast((item): item is Extract<ChatMessage, { kind: 'user' }> => item.kind === 'user'),
    [messages],
  );
  const { handleHistoryKeyDown, cancelHistoryOnPointerDown } = useChatQueryHistory({
    queries: userQueries,
    input,
    setInput,
    textareaRef,
    disabled: menuVisible,
    onRecall: (value, index) => {
      setCaret(value.length);
      setMenuDismissed(true);
      const targets = userDrafts[index]?.mentions.filter((mention) => mention.kind === 'devbox') ?? [];
      setSelectedMentions((current) => [...current.filter((mention) => mention.kind !== 'devbox'), ...targets]);
    },
  });

  const dispatchMessage = useCallback(async (draft: QueuedChatMessage): Promise<'sent' | 'deferred' | 'failed'> => {
    const mentions = pruneChatMentions(draft.text, draft.mentions)
      .filter((mention) => mention.kind === 'chat' || draft.text.includes(mention.token));
    const resourceIds = draft.resources.map((resource) => resource.resourceId);
    const draftKey = JSON.stringify({ text: draft.text, cwdRepo: draft.cwdRepo, cwdPath: draft.cwdPath, mentions, resourceIds, collaborationTarget: draft.collaborationTarget });
    const requestId = retryDraft.current?.key === draftKey ? retryDraft.current.requestId : crypto.randomUUID();
    startupRecovery.remember(requestId, { input: draft.text, resources: draft.resources, mentions: draft.mentions, collaborationTarget: draft.collaborationTarget });
    const baselineUserCount = canonicalUserCount(messages);
    setEvents((current) => mergeEvents(current, [{
      actionId: requestId,
      receivedOrder: receivedOrder.current++,
      stage: 'started',
      payload: {
        seq: 0,
        text: draft.text,
        resources: draft.resources,
        mentions: draft.mentions,
        localSubmission: true,
        messageId: requestId,
        actor: currentActor ?? undefined,
        baselineUserCount,
      },
    }]));
    setPendingUser([{ requestId, baselineUserCount, text: draft.text, resources: draft.resources, mentions: draft.mentions, status: 'sending' }]);
    const mayDelegate = mentions.some((mention) => mention.kind === 'agent');
    if (!mayDelegate) {
      setRunning(true);
      onRunningChange?.(chatId, true);
    }
    try {
      retryDraft.current = { key: draftKey, requestId };
      const res = await fetch(withBase('/api/tasks/chat/send'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId, text: draft.text, cwdRepo: draft.cwdRepo, cwdPath: draft.cwdPath, mentions, resourceIds, collaborationTarget: draft.collaborationTarget, requestId }),
      });
      const json = await res.json();
      if (!json.ok) {
        const error = chatSendError(json) || `发送失败 (status ${json.status ?? '?'})`;
        if (isActiveTurnConflict(error)) {
          // The queue raced the heartbeat-derived run state. Keep the item and
          // wait for the original turn's SSE/poll terminal signal.
          retryDraft.current = null;
          startupRecovery.forget(requestId);
          setPendingUser((current) => removePendingUser(current, requestId));
          setEvents((current) => current.filter((event) => !(
            event.stage === 'started'
            && event.actionId === requestId
            && event.payload.localSubmission === true
          )));
          setRunning(true);
          onRunningChange?.(chatId, true);
          return CHAT_QUEUE_DISPATCH_DEFERRED;
        }
        throw new Error(error);
      }
      if (json.agentDelegated) {
        retryDraft.current = null;
        startupRecovery.forget(requestId);
        setPendingUser((current) => removePendingUser(current, requestId));
        setEvents((current) => current.filter((event) => !(event.actionId === requestId && event.payload.localSubmission === true)));
        void refreshAgentDispatches();
        return CHAT_QUEUE_DISPATCH_SENT;
      }
      if (json.collaborative && typeof json.chatId === 'string') onChatCreated?.(json.chatId);
      else if (typeof json.title === 'string' && !generatedTitleReceived.current) onTitleChange?.(chatId, json.title);
      retryDraft.current = null;
      setSessionInitialized(!startupRecovery.missingSession(requestId));
      return CHAT_QUEUE_DISPATCH_SENT;
    } catch (err) {
      startupRecovery.forget(requestId);
      setRunning(false);
      onRunningChange?.(chatId, false);
      setPendingUser((current) => removePendingUser(current, requestId));
      setEvents((current) => current.filter((event) => !(
        event.stage === 'started'
        && event.actionId === requestId
        && event.payload.localSubmission === true
      )));
      message.error(err instanceof Error ? err.message : String(err));
      return CHAT_QUEUE_DISPATCH_FAILED;
    }
  }, [chatId, currentActor, message, messages, onChatCreated, onRunningChange, onTitleChange, refreshAgentDispatches, startupRecovery.remember, startupRecovery.forget, startupRecovery.missingSession]);

  const steering = useChatSteering({
    chatId, running,
    interactionSnapshot: interaction.snapshot,
    refreshInteraction: interaction.refresh,
    blocked: readOnly || liveReadOnly || stale || awaitingUser || !composerReady || !workingDirectoryReady || resourceUpload.uploading || effortSaving,
    draft: { text: input, resources: selectedResources, mentions: selectedMentions, collaborationTarget },
    events,
    onAccepted: (receipt) => setEvents((current) => acceptUserMessage(current, receipt, receivedOrder.current++)),
    clearDraft: () => { setInput(''); setSelectedResources([]); setSelectedMentions([]); setCaret(0); },
    normalSend: async () => { await send(); },
    queueLength: messageQueue.length,
    refreshQueue: refreshMessageQueue,
    notify: (text) => { message.info(text); },
  });

  const submitOnce = useChatSubmitGuard(chatId);
  const send = useCallback(async () => {
    if (effortContext.saving) { message.info('推理强度仍在保存，请稍后发送'); return; }
    if (!workingDirectoryReady) {
      message.info('请等待工作目录加载完成，加载失败时请重试');
      return;
    }
    if (steering.busy) { message.info('这条插入消息仍在确认，请勿重复发送'); return; }
    if (collaborationTarget) { message.warning('旧版跨用户协同已停用，请移除后重新 @ 用户'); return; }
    if (hasUserReferences && selectedMentions.some((mention) => mention.kind === 'user' && !mention.referenceId)) { message.info('正在创建用户会话引用，请稍后发送'); return; }
    if (!running && userReferences.blocked) { message.info('用户会话资料仍在准备，请在准备完成后发送；失败时可重试或移除引用'); return; }
    if (!composerReady) {
      message.info('对话状态仍在加载，请稍后发送');
      return;
    }
    const text = input.trim();
    if (presentation === 'sidebar' && /^\/(?:new|fork)(?:\s|$)/.test(text)) {
      message.info('请使用上方“新建对话”替换临时对话');
      return;
    }
    if (!text && selectedResources.length === 0) return;
    try { assertNoSelfChatMention(text, selectedMentions, chatId); }
    catch { message.error(`${SELF_CHAT_REFERENCE_ERROR}，请移除引用后重发`); return; }
    if (/^\/effort(?:\s|$)/.test(text)) {
      if (!composerCapabilitiesReady) { message.info('推理强度仍在加载，请稍后重试'); return; }
      const requestedEffort = text.slice('/effort'.length).trim().toLowerCase();
      if (!requestedEffort) {
        if (!efforts.length && currentEffort === 'default') { message.info('当前会话暂不支持调整推理强度，请检查 Agent 和 Claude Code 版本'); return; }
        setInput('');
        setCaret(0);
        setMenuDismissed(true);
        setEffortSelectorRequest((value) => ({ context: effortContext, sequence: value.sequence + 1 }));
      } else if (await saveEffort(requestedEffort)) {
        setInput((current) => current.trim() === text ? '' : current);
        setMenuDismissed(true);
      }
      return;
    }
    if (!running && text.startsWith('/')) {
      if (!composerCapabilitiesReady) {
        message.info('命令与 Skill 列表仍在加载，请稍后重试');
        return;
      }
      const commandName = text.slice(1).split(/\s+/, 1)[0];
      if (commandName === 'model') {
        const requestedModel = text.slice('/model'.length).trim().toLocaleLowerCase();
        if (!models.some((model) => model.id === requestedModel)) {
          message.error('请选择一个支持的 Claude 模型');
          return;
        }
        await submitOnce(async () => {
          setInput('');
          setCaret(0);
          await runModelCommand(requestedModel);
        });
        return;
      }
      if (commandName === 'plan') {
        await submitOnce(async () => {
          setInput('');
          setCaret(0);
          await runPermissionModeCommand();
        });
        return;
      }
    }
    const draft: QueuedChatMessage = {
      id: crypto.randomUUID(),
      text,
      resources: selectedResources,
      mentions: (() => {
        const skillMention = claudeSkillMentionForPrompt(text, commands) as ComposerMention | null;
        if (!skillMention) return selectedMentions;
        return [
          ...selectedMentions.filter((mention) => mention.kind !== 'skill'),
          skillMention,
        ];
      })(),
      collaborationTarget,
      cwdRepo,
      cwdPath,
    };
    const disposition = chatDraftDisposition({
      collaboration: Boolean(collaborationTarget),
      sessionInitialized,
      running,
      queueLength: messageQueue.length,
    });
    if (disposition === 'block-collaboration') {
      message.warning('协同发起需要等待当前对话和待发送队列完成');
      return;
    }
    if (disposition === 'queue' && messageQueue.length >= CHAT_MESSAGE_QUEUE_LIMIT) {
      message.warning(`待发送队列最多支持 ${CHAT_MESSAGE_QUEUE_LIMIT} 条消息`);
      return;
    }
    await submitOnce(async () => {
      if (disposition === 'queue') {
        try {
          await enqueueMessage(draft, !running && messageQueue.length === 0);
        } catch (error) {
          message.error(error instanceof Error ? error.message : String(error));
          return;
        }
        userReferences.retain();
        if (clearMatchingDraft({ input, resources: selectedResources, mentions: selectedMentions, collaborationTarget })) setCaret(0);
        queueDispatchBlocked.current = false;
        return;
      }
      userReferences.retain();
      setInput('');
      setCaret(0);
      setSelectedMentions([]);
      setSelectedResources([]);
      setCollaborationTarget(null);
      queueDispatchBlocked.current = false;
      const sent = await dispatchMessage(draft);
      if (sent === CHAT_QUEUE_DISPATCH_DEFERRED) {
        if (draft.collaborationTarget) {
          message.warning('协同发起需要等待当前对话完成');
          setInput(text);
          setCaret(text.length);
          setSelectedMentions(draft.mentions);
          setSelectedResources(draft.resources);
          setCollaborationTarget(draft.collaborationTarget);
          return;
        }
        try {
          await enqueueMessage(draft);
        } catch (error) {
          message.error(error instanceof Error ? error.message : String(error));
          setInput(text);
          setCaret(text.length);
          setSelectedMentions(draft.mentions);
          setSelectedResources(draft.resources);
          setCollaborationTarget(draft.collaborationTarget);
        }
      } else if (sent === CHAT_QUEUE_DISPATCH_FAILED) {
        setInput(text);
        setCaret(text.length);
        setSelectedMentions(draft.mentions);
        setSelectedResources(draft.resources);
        setCollaborationTarget(draft.collaborationTarget);
      }
    });
  }, [submitOnce, presentation, chatId, steering.busy, hasUserReferences, userReferences, workingDirectoryReady, clearMatchingDraft, collaborationTarget, commands, composerCapabilitiesReady, composerReady, currentEffort, cwdPath, cwdRepo, dispatchMessage, effortContext, efforts.length, enqueueMessage, input, message, messageQueue.length, models, runModelCommand, runPermissionModeCommand, running, saveEffort, selectedMentions, selectedResources, sessionInitialized, setCollaborationTarget, setInput, setSelectedMentions, setSelectedResources]);

  const stop = useCallback(async () => {
    if (!running || stopping) return;
    setStopping(true);
    try {
      const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/command`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'stop', cwdRepo, cwdPath }),
      });
      const json = await res.json();
      const stopTarget = responseReady
        ? backgroundTasks.length > 0 ? '后台任务' : '当前进程'
        : '当前对话';
      if (!json.ok) throw new Error(json.error || `终止${stopTarget}失败`);
      if (json.reconciled || json.result?.interrupted === false) {
        setRunning(false);
        setStale(false);
        setStopping(false);
        setResponseReady(false);
        setBackgroundTasks([]);
        onRunningChange?.(chatId, false);
      }
      if (!responseReady) {
        const latestPendingUser = pendingUser[pendingUser.length - 1];
        if (!input.trim()) {
          const recovered = restoreDevboxTargetDraft(latestPendingUser?.text ?? latestUserMessage?.text ?? '',
            latestPendingUser?.mentions ?? latestUserMessage?.mentions);
          setInput(recovered.text);
          setSelectedMentions(recovered.mentions);
          setCaret(recovered.text.length);
        }
        if (selectedResources.length === 0) {
          setSelectedResources(latestPendingUser?.resources ?? latestUserMessage?.resources ?? []);
        }
      }
      message.success(`已请求终止${stopTarget}`);
    } catch (err) {
      setStopping(false);
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [backgroundTasks.length, chatId, cwdPath, cwdRepo, input, latestUserMessage, message, onRunningChange, pendingUser, responseReady, running, selectedResources.length, setInput, setSelectedMentions, setSelectedResources, stopping]);

  const renderMessage = (item: Extract<ClaudeListItem, { type: 'message' }>) => (
    <ChatSearchTarget key={item.key} id={item.key}>
      <MessageBubble
        taskId={taskId}
        chatId={chatId}
        msg={item.message}
        isLatestAssistant={item.message.key === latestAssistantMessageKey}
        s={s}
        pending={item.pending}
        readOnly={readOnly}
        onOpenSubagent={onChatSelect}
        onInteractionAnswered={(requestId, answers) => {
          const event: RawChatEvent = {
            actionId: `interaction-answer:${requestId}`,
            receivedOrder: receivedOrder.current++,
            stage: 'interaction-resolved',
            payload: { requestId, answers },
          };
          setEvents((current) => mergeEvents(current, [event]));
        }}
      />
      {item.message.kind === 'user' && item.message.actionId && agentDispatchGroups.has(item.message.actionId)
        ? <AgentChatDispatchCards group={agentDispatchGroups.get(item.message.actionId)!} onOpen={onChatSelect} s={s} /> : null}
    </ChatSearchTarget>
  );

  const workingDirectoryControl = workingDirectoryLocked ? (
    <Text
      type="secondary"
      ellipsis={{ tooltip: cwdPath === '.' ? '.' : `./${cwdPath}` }}
      style={{ minWidth: 0, maxWidth: 240, fontSize: typography.fontSize.xs, lineHeight: '32px' }}
    >
      {cwdPath === '.' ? '.' : `./${cwdPath}`}
    </Text>
  ) : (
    <ChatWorkingDirectoryBar
      chatId={chatId}
      cwdRepo={cwdRepo}
      value={cwdPath}
      disabled={loading || !cwdHydrated}
      onReadyChange={setDirectoryReadyChatId}
      onChange={changeWorkingDirectory}
      onFocusComposer={() => textareaRef.current?.focus()}
    />
  );

  return (
    <div data-chat-search-panel={chatId} style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* 头部 */}
      <div
        className="weacon-chat-header"
        style={{
          padding: presentation === 'sidebar' ? `${space[2]}px ${space[3]}px` : `${space[3]}px ${space[4]}px`,
          borderBottom: `1px solid ${s.borderSecondary}`,
          display: 'flex',
          alignItems: 'center',
          gap: space[2],
          flex: '0 0 auto',
        }}
      >
        {presentation === 'main' && taskPickerAction}
        <AgentProviderIcon provider="claude-code" size={12} className="weacon-chat-provider-icon" style={{ color: s.textTertiary }} />
        {presentation === 'sidebar' && <Text type="secondary">Claude Code</Text>}
        {presentation === 'main' && <div className="weacon-chat-identity" style={{ display: 'flex', alignItems: 'center', gap: space[1], flex: '1 1 160px', minWidth: 'min(112px, 30%)' }}>
          <Text className="weacon-chat-devbox" type="secondary" ellipsis style={{ maxWidth: '32%', flexShrink: 1 }} title={devboxName}>
            {devboxName}
          </Text>
          <Text className="weacon-chat-devbox" type="secondary">/</Text>
          <Text strong ellipsis style={{ minWidth: 0 }} title={taskName}>
            {taskName}
          </Text>
        </div>}
        {presentation === 'main' && <ShellResumeButton chatId={chatId} providerLabel="Claude Code" running={running} readOnly={readOnly} />}
        <ChatSessionId sessionId={sessionId} />
        {presentation === 'main' && <Text className="weacon-chat-provider-status" type="secondary" style={{ fontSize: typography.fontSize.xs, display: 'inline-flex', alignItems: 'center' }}>
          claude code · {externalSession ? '本地对话' : readOnly ? '历史只读' : '实时'}
        </Text>}
        {currentModel !== 'default' && <div className="weacon-chat-model"><BusinessTag type="neutral"><span className="weacon-chat-model-label" title={currentModel}>{currentModel}</span></BusinessTag></div>}
        {running && !stale && (
          <BusinessTag
            type={awaitingUser || responseReady ? 'warning' : 'running'}
            icon={awaitingUser || responseReady ? undefined : <LoadingOutlined spin />}
            style={{ marginLeft: 'auto' }}
          >
            {awaitingUser ? '等待回答' : responseReady
              ? backgroundTasks.length > 0 ? `后台运行 ${backgroundTasks.length}` : '回复完成'
              : '运行中'}
          </BusinessTag>
        )}
        {stale && <BusinessTag type="warning" style={{ marginLeft: 'auto' }}>状态失联</BusinessTag>}
        {presentation === 'main' && sideChatAction}
        {headerRightAction}
        {historyPreview && !previewHistoryError && <ChatHistoryPreviewRefresh loading={loading} onRefresh={retryHistory} />}
      </div>

      {running && !stale && responseReady && <ClaudeBackgroundTaskBanner tasks={backgroundTasks} />}
      {historyPreview && previewHistoryError && <ChatHistoryPreviewError error={previewHistoryError} loading={loading} onRetry={retryHistory} />}

      {/* 消息区 */}
      <VirtualChatList
        streamRecovery={externalSession ? externalStreamRecovery : chatStreamRecovery}
        items={listItems}
        getItemGap={chatOperationItemGap}
        historyEntries={historyEntries}
        searchItems={listItems}
        searchHistoryState={loading ? 'loading' : searchHistoryState}
        resetKey={chatId}
        getItemKey={(item) => item.key}
        renderItem={(item) => item.type === 'running' ? (
          <div style={{ display: 'flex', gap: space[2], color: s.textTertiary, alignItems: 'center' }}>
            <AgentProviderIcon provider="claude-code" size={12} />
            <span className="weacon-status-dot" aria-hidden data-pulse="true" style={{ color: s.colorRunning }} />
            <span className="weacon-shimmer" style={{ fontSize: typography.fontSize.sm }}>claude 正在思考…</span>
          </div>
        ) : item.type === 'operations' ? (
          <ChatOperationGroup
            groupKey={item.key}
            count={item.items.length}
            expanded={expandedOperationKeys.has(item.key)}
            onToggle={() => toggleOperationGroup(item.key)}
            s={s}
          >
            {item.items.map(renderMessage)}
          </ChatOperationGroup>
        ) : renderMessage(item)}
        estimateSize={(item) => item.type === 'operations'
          ? 20
          : item.type === 'running'
          ? 28
          : item.message.kind === 'ask-user'
            ? 180
            : item.message.kind === 'activity'
              ? 112
              : item.message.kind === 'subagent'
                ? 150
              : 88}
        emptyState={loading ? (
          <div style={{ textAlign: 'center', padding: space[6] }}>
            <Spin />
          </div>
        ) : previewHistoryError ? null : (
          <Empty description={<Text type="secondary">{historyPreview ? '暂无对话内容' : '开始和 claude code 对话吧'}</Text>} style={{ paddingTop: space[8] }} />
        )}
        footer={<><ChatSteeringReceipts chatId={chatId} items={steering.receipts} /><ChatContextIndicator events={events} onCompact={readOnly ? undefined : runCompactCommand} compacting={compacting || compactionActive} busy={compacting || compactionActive || running} /></>}
      />

      {/* 输入区 */}
      {!readOnly ? <div style={{ flex: '0 0 auto', position: 'relative' }}>
        <div
          className="weacon-chat-input-area"
          {...resourceDrop.dropHandlers}
          style={{
            padding: space[3],
            position: 'relative',
            zIndex: 3,
            background: s.bgContainer,
          }}
        >
          <ChatResourceDropOverlay visible={resourceDrop.dragActive} />
          <ChatMessageQueue
            items={queueFeedback.queueItems}
            onInject={running && !stale ? (id) => { const item = messageQueue.find((entry) => entry.id === id); if (item) void steering.submit(item); } : undefined}
            canInject={(id) => { const item = messageQueue.find((entry) => entry.id === id); return Boolean(item && item.status === 'queued' && !item.blocked && !item.collaborationTarget && !item.mentions.some((mention) => mention.kind === 'user' || mention.kind === 'agent' || mention.kind === 'devbox') && !steering.uncertainQueueIds.includes(id)); }}
            injectingId={steering.injectingId}
            onRemove={(id) => {
              if (queueDispatching.current !== id) {
                queueDispatchBlocked.current = false;
                void removeQueuedMessage(id).then((item) => {
                  if (!item) return;
                  if (input.trim() || selectedResources.length > 0 || selectedMentions.length > 0 || collaborationTarget) {
                    message.info('已取消排队；当前草稿已有内容，未覆盖输入框');
                    return;
                  }
                  setInput(item.text);
                  setCaret(item.text.length);
                  setSelectedMentions(item.mentions);
                  setSelectedResources(item.resources);
                  setCollaborationTarget(item.collaborationTarget);
                  window.requestAnimationFrame(() => textareaRef.current?.focus());
                }).catch((error) => message.error(error instanceof Error ? error.message : String(error)));
              }
            }}
            onRetry={(id) => {
              queueDispatchBlocked.current = false;
              void retryQueuedMessage(id).catch((error) => message.error(error instanceof Error ? error.message : String(error)));
            }}
          />
          <ChatUserReferenceProgress mentions={selectedMentions} references={userReferences.references} error={userReferences.error} onRetry={(userId) => void userReferences.prepare(userId)} onRemove={(mention) => {
            setInput((current) => current.split(mention.token).join('').trimEnd());
            setSelectedMentions((current) => current.filter((item) => item.token !== mention.token));
          }} />
          <ChatComposerFrame collaboration={Boolean(collaborationTarget)}>
            <div style={{ position: 'relative' }}>
              {menuVisible && (
                <ComposerSuggestionsPopover
                  id={`claude-composer-listbox-${chatId}`}
                  ref={menuRef}
                  mode={mode}
                  role={treeVisible ? undefined : 'listbox'}
                  tabs={trigger?.type === 'mention' && (
                    <ComposerCategoryTabs value={activeCategory} onChange={setActiveCategory} mode={mode} devboxAvailable={devboxAvailable} />
                  )}
                >
              {treeVisible ? (
                activeCategory === 'devbox'
                  ? <ComposerDevboxTree ref={treeRef} onActiveChange={setTreeActiveId} chatId={chatId} query={trigger?.query ?? ''} onSelect={selectDevboxTarget} />
                  : <ReferenceTree key={chatId} ref={treeRef} onActiveChange={setTreeActiveId} chatId={chatId} query={trigger?.query ?? ''} onSelect={(mention) => selectOption({ key: mention.id, type: 'mention', mention })} />
              ) : mentionLoading && composerOptions.length === 0 ? (
                <div style={{ padding: space[3], textAlign: 'center' }}><Spin size="small" /></div>
              ) : composerOptions.length === 0 ? (
                <Text type="secondary" style={{ display: 'block', padding: `${space[2]}px ${space[3]}px` }}>没有匹配项</Text>
              ) : composerOptions.map((option, index) => {
                const active = index === activeOption;
                const highlightQuery = trigger?.query ?? '';
                const group = option.type === 'command' ? commandGroup(option.command) : null;
                const previous = composerOptions[index - 1];
                const previousGroup = previous?.type === 'command' ? commandGroup(previous.command) : null;
                const mentionGroup = option.type === 'mention' ? composerMentionGroup(option.mention) : null;
                const previousMentionGroup = previous?.type === 'mention' ? composerMentionGroup(previous.mention) : null;
                return (
                  <div key={option.key}>
                    {group && group !== previousGroup ? (
                      <div
                        style={{
                          padding: `${index === 0 ? space[1] : space[2]}px ${space[3]}px ${space[1]}px`,
                          color: s.textTertiary,
                          fontSize: typography.fontSize.xs,
                          fontWeight: 600,
                        }}
                      >
                        {commandGroupLabel(group)}
                      </div>
                    ) : null}
                    {mentionGroup && mentionGroup !== previousMentionGroup ? (
                      <div style={{ padding: `${index === 0 ? space[1] : space[2]}px ${space[3]}px ${space[1]}px`, color: s.textTertiary, fontSize: typography.fontSize.xs, fontWeight: 600 }}>
                        {mentionGroup}
                      </div>
                    ) : null}
                    <button
                      id={`claude-composer-option-${chatId}-${index}`}
                      data-option-index={index}
                      role="option"
                      aria-selected={active}
                      aria-disabled={option.type === 'mention' && option.mention.enabled === false}
                      type="button"
                      onMouseEnter={() => setActiveOption(index)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => selectOption(option)}
                      style={{
                        width: '100%', border: 0, background: active ? s.bgHover : 'transparent', color: s.textPrimary,
                        padding: `${space[2]}px ${space[3]}px`, textAlign: 'left', cursor: 'pointer', borderRadius: radius.sm,
                      }}
                    >
                      {option.type === 'command' ? (
                        option.command.source === 'skill' || option.command.source === 'plugin'
                          ? <ComposerSkillOption skill={option.command} query={highlightQuery} slash />
                          : <><Text strong>/<ComposerMatchText value={option.command.name} query={highlightQuery} /></Text><Text type="secondary" style={{ marginLeft: space[2], fontSize: typography.fontSize.xs }}><ComposerMatchText value={option.command.description} query={highlightQuery} /></Text></>
                      ) : option.type === 'model' ? (
                        <><Text strong>{option.model.displayName ?? option.model.id}</Text><Text type="secondary" style={{ marginLeft: space[2], fontSize: typography.fontSize.xs }}>{option.model.id === currentModel ? '当前' : option.model.id}</Text></>
                      ) : (
                        option.mention.kind === 'skill'
                          ? <ComposerSkillOption skill={option.mention} query={highlightQuery} />
                          : <><BusinessTag>{option.mention.kind === 'agent' ? 'Agent' : '会话'}</BusinessTag><Text strong style={{ marginLeft: space[2] }}><ComposerMatchText value={option.mention.label} query={highlightQuery} /></Text>{(option.mention.email || option.mention.detail || option.mention.description) && <Text type="secondary" ellipsis style={{ display: 'block', marginTop: space[1], fontSize: typography.fontSize.xs }}><ComposerMatchText value={option.mention.detail || option.mention.description || option.mention.email} query={highlightQuery} /></Text>}</>
                      )}
                    </button>
                  </div>
                );
              })}
              <div style={{ padding: `${space[1]}px ${space[3]}px`, color: s.textTertiary, fontSize: typography.fontSize.xs, borderTop: `1px solid ${s.borderSecondary}` }}>
                {treeVisible && activeCategory !== 'chat' ? '↑↓ 浏览 · Enter/Tab 选择 · Shift+Enter 展开 · ←→ 切换分类 · Esc 关闭' : treeVisible ? '↑↓ 浏览 · Enter/Tab 展开或引用 · ←→ 切换分类 · Esc 关闭' : <>{trigger?.type === 'mention' ? '←→ 切换分类 · ' : ''}↑↓ 选择 · Enter/Tab 确认 · Esc 关闭</>}
              </div>
                </ComposerSuggestionsPopover>
              )}
              <ChatComposerInput key={chatId} mentions={selectedMentions}
                onRestoreMentions={(restored) => setSelectedMentions((current) => [...current, ...restored.filter((item) => !current.some((entry) => entry.token === item.token))] as ComposerMention[])}
                expanded={composerExpanded} onExpandedChange={setComposerExpanded}
                ref={textareaRef}
                value={input}
                onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
                  setInput(e.target.value);
                  setCaret(e.target.selectionStart);
                  setMenuActivatedChatId(chatId);
                  setMenuDismissed(false);
                }}
                onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
                onPointerDown={cancelHistoryOnPointerDown}
                onPaste={handleComposerPaste}
                placeholder="输入消息；@ 引用，/ 执行命令"
                onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                  const intent = resolveComposerSubmitIntent(e, composerExpanded);
                  if (intent === 'compose') return;
                  if (intent === 'ignore') { e.preventDefault(); return; }
                  if (menuVisible && treeVisible && activeCategory !== 'chat' && treeRef.current?.handleKeyDown(e)) return;
                  if (intent === 'steer') { e.preventDefault(); if (/^\s*\/effort(?:\s|$)/.test(input)) void send(); else void steering.submit(); return; }
                  if (menuVisible && trigger?.type === 'mention' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                    e.preventDefault();
                    setActiveCategory((current) => nextComposerCategory(current, e.key === 'ArrowRight' ? 1 : -1, devboxAvailable));
                    return;
                  }
                  if (menuVisible && treeVisible && activeCategory === 'chat') {
                    if (treeRef.current?.handleKeyDown(e)) return;
                    if (e.key === 'Enter' && !e.shiftKey || e.key === 'Tab') { e.preventDefault(); return; }
                  }
                  if (menuVisible && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                    e.preventDefault();
                    const direction = e.key === 'ArrowDown' ? 1 : -1;
                    setActiveOption((current) => composerOptions.length ? (current + direction + composerOptions.length) % composerOptions.length : 0);
                    return;
                  }
                  if (menuVisible && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && composerOptions.length > 0) {
                    e.preventDefault();
                    selectOption(composerOptions[Math.min(activeOption, composerOptions.length - 1)]);
                    return;
                  }
                  if (menuVisible && e.key === 'Escape') {
                    e.preventDefault();
                    setMenuDismissed(true);
                    return;
                  }
                  if (intent === 'send') { e.preventDefault(); void send(); return; }
                  if (handleHistoryKeyDown(e)) return;
                  insertComposerIndent({ event: e, setInput, textareaRef, onCaretChange: setCaret });
                }}
                aria-expanded={menuVisible} aria-haspopup={treeVisible ? "tree" : "listbox"}
                aria-controls={menuVisible ? treeVisible ? `composer-${activeCategory}-tree-${chatId}` : `claude-composer-listbox-${chatId}` : undefined}
                aria-activedescendant={menuVisible ? treeVisible ? treeActiveId : composerOptions.length ? `claude-composer-option-${chatId}-${activeOption}` : undefined : undefined}
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: space[2], padding: `0 ${space[2]}px ${space[2]}px` }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                {collaborationTarget && (
                  <div style={{ marginBottom: space[1] }}>
                    <CollaborationUserTag target={collaborationTarget} onRemove={() => setCollaborationTarget(null)} disabled={running && !responseReady} />
                  </div>
                )}
                {supportsImages && !collaborationTarget ? (
                  <ChatAttachmentPicker
                    chatId={chatId}
                    resources={selectedResources}
                    uploadFiles={resourceUpload.uploadFiles}
                    removeResource={resourceUpload.removeResource}
                    uploading={resourceUpload.uploading}
                    iconOnly
                    compact
                    trailing={workingDirectoryControl}
                  />
                ) : workingDirectoryControl}
              </div>
              <div className="weacon-chat-model weacon-chat-composer-model">
                <ClaudeEffortSelector
                  key={`${chatId}:${cwdPath}`}
                  effort={currentEffort}
                  efforts={efforts}
                  saving={effortSaving}
                  ready={composerCapabilitiesReady}
                  disabled={!workingDirectoryReady || steering.busy}
                  request={effortSelectorRequest.context === effortContext ? effortSelectorRequest.sequence : 0}
                  onSelect={saveEffort}
                />
              </div>
              {running ? (
                <ChatRunningActionButton
                  hasContent={Boolean(input.trim()) || selectedResources.length > 0}
                  queueDisabled={!workingDirectoryReady || resourceUpload.uploading || effortSaving}
                  steerDisabled={hasAgentReferences || hasUserReferences || hasDevboxTarget || !workingDirectoryReady || resourceUpload.uploading || effortSaving}
                  steering={steering.busy}
                  stopping={stopping}
                  stopLabel={responseReady ? (backgroundTasks.length > 0 ? '终止后台任务' : '终止当前进程') : '终止当前对话'}
                  queueHint={createsDevboxChat ? '将新建 Chat 请求加入队列' : responseReady ? (backgroundTasks.length > 0 ? '后台结束后发送' : '收尾完成后发送') : undefined}
                  steerHint={hasDevboxTarget ? 'DevBox 目标请使用普通发送或加入队列' : hasAgentReferences ? 'Agent 引用请使用正常发送或加入队列' : hasUserReferences ? '用户会话引用请使用正常发送或加入队列' : steering.capability?.reason || '引导当前对话'}
                  onQueue={() => void send()}
                  onSteer={() => { if (/^\s*\/effort(?:\s|$)/.test(input)) void send(); else void steering.submit(); }}
                  onStop={() => void stop()}
                />
              ) : (
                <>
                  {/* 仅隐藏模式控件，保留现有权限设置与命令行为。 */}
                  <div hidden>
                    <Dropdown
                      trigger={['click']}
                      menu={{
                        selectedKeys: [permissionMode],
                        items: CLAUDE_PERMISSION_MODES.map((mode) => ({
                          key: mode,
                          label: CLAUDE_PERMISSION_MODE_META[mode].label,
                          title: CLAUDE_PERMISSION_MODE_META[mode].description,
                        })),
                        onClick: ({ key }) => {
                          if (key !== permissionMode) void runPermissionModeCommand(key as ClaudePermissionMode);
                        },
                      }}
                    >
                      <Tooltip placement="right" title={CLAUDE_PERMISSION_MODE_META[permissionMode].description}>
                        <button
                          type="button"
                          aria-label="选择 Claude Code 模式"
                          style={{
                            marginBottom: space[2],
                            border: `1px solid ${CLAUDE_PERMISSION_MODE_META[permissionMode].border}`,
                            borderRadius: radius.sm,
                            padding: `2px ${space[2]}px`,
                            color: CLAUDE_PERMISSION_MODE_META[permissionMode].color,
                            background: CLAUDE_PERMISSION_MODE_META[permissionMode].background,
                            fontSize: typography.fontSize.xs,
                            lineHeight: '18px',
                            cursor: 'pointer',
                          }}
                        >
                          {CLAUDE_PERMISSION_MODE_META[permissionMode].label}
                        </button>
                      </Tooltip>
                    </Dropdown>
                  </div>
                  <ChatSendButton
                    onSend={() => void send()}
                    disabled={steering.busy || !workingDirectoryReady || resourceUpload.uploading || effortSaving || (!input.trim() && selectedResources.length === 0)}
                    expanded={composerExpanded}
                    hint={createsDevboxChat ? '新建 Chat' : undefined}
                  />
                </>
              )}
            </div>
          </ChatComposerFrame>
        </div>
      </div> : (
        <div style={{ padding: space[3], borderTop: `1px solid ${s.borderSecondary}`, textAlign: 'center' }}>
          {externalSession ? externalHistoryError && <Text type="secondary">本地会话同步暂不可用：{externalHistoryError}</Text>
            : <Text type="secondary">{liveReadOnly ? '协同发起 · 正在实时追踪对方 Devbox 会话' : '旁观模式 · 仅可查看历史记录'}</Text>}
        </div>
      )}
    </div>
  );
}

// ── 消息气泡 ─────────────────────────────────────────────────────────────────

function MessageBubble({
  taskId,
  chatId,
  msg,
  isLatestAssistant,
  s,
  pending,
  readOnly,
  onInteractionAnswered,
  onOpenSubagent,
}: {
  taskId: string;
  chatId: string;
  msg: ChatMessage;
  isLatestAssistant?: boolean;
  s: ReturnType<typeof getSemantic>;
  pending?: boolean;
  readOnly?: boolean;
  onInteractionAnswered?: (requestId: string, answers: AskUserAnswers) => void;
  onOpenSubagent?: (subagentChatId: string) => void;
}) {
  if (msg.kind === 'image') {
    const isUser = msg.role === 'user';
    return (
      <div style={{ display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start', gap: space[2], alignItems: 'flex-start' }}>
        {!isUser && <AgentProviderIcon provider="claude-code" size={12} style={{ color: s.textTertiary }} />}
        <TimestampedBubble collapseTone={isUser ? 'user' : 'default'} occurredAt={msg.occurredAt} s={s} style={{ maxWidth: '85%' }}>
          <div style={{ padding: isUser ? space[2] : 0, borderRadius: radius.lg, background: isUser ? s.bgUserBubble : 'transparent' }}>
            {isUser && <ChatMessageOrigin origin={msg.origin} />}
            <ChatInlineImageGallery images={msg.images} />
          </div>
        </TimestampedBubble>
        {isUser && <ChatMessageAvatar actor={msg.actor} />}
      </div>
    );
  }
  if (msg.kind === 'user') {
    // A subagent's conclusion is injected as a user turn wrapped in
    // <weacon-subagent-result>. Detect it and render a dedicated left-side card
    // (attributed to the agent side) instead of a right-side user bubble.
    const subagentResult = parseSubagentResult(msg.text);
    if (subagentResult) {
      return (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: space[2] }}>
          <AgentProviderIcon provider="claude-code" size={12} style={{ color: s.textTertiary, marginTop: space[1] }} />
          <TimestampedBubble collapseTone="default" occurredAt={msg.occurredAt} s={s} style={{ maxWidth: '85%' }}>
            <ChatSubagentResultCard
              result={subagentResult}
              onOpenSubagent={onOpenSubagent}
              s={s}
            />
          </TimestampedBubble>
        </div>
      );
    }
    const chatPrompt = parseChatSessionPrompt(msg.text, msg.skillName);
    const userPromptReferences = [...chatPrompt.userReferences, ...(msg.mentions ?? []).filter((mention) => mention.kind === 'user' && mention.userId && !chatPrompt.userReferences.some((reference) => reference.userId === mention.userId)).map((mention) => ({ userId: mention.userId!, name: mention.label || mention.userId!, referenceId: mention.referenceId || '', path: '' }))];
    chatPrompt.text = userSessionDisplayText(chatPrompt.text, userPromptReferences);
    const feishuRequest = parseFeishuCurrentRequest(chatPrompt.text);
    const observerPrompt = feishuRequest === null ? parseObserverPrompt(chatPrompt.text) : null;
    const promptText = feishuRequest ?? observerPrompt?.question ?? chatPrompt.text;
    const promptMentions = chatPrompt.devboxTarget ? [...(msg.mentions ?? []), ...chatPrompt.devboxTarget.mentions] : msg.mentions ?? [];
    const createsDevboxChat = chatPrompt.devboxTarget ? chatPrompt.devboxTarget.mode === 'create' : undefined;
    return (
      <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start', gap: space[2] }}>
        <TimestampedBubble
          actions={promptText.trim() ? <ChatMessageActions kind="prompt" text={chatMentionDisplayText(promptText, promptMentions, createsDevboxChat)} /> : undefined}
          collapseTone="user"
          occurredAt={msg.occurredAt}
          pending={pending}
          s={s}
          style={{ maxWidth: '80%' }}
        >
          <div
            style={{
              background: s.bgUserBubble,
              color: s.textPrimary,
              padding: `${space[2]}px ${space[3]}px`,
              borderRadius: radius.lg,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontSize: typography.fontSize.base,
            }}
          >
            <ChatMessageOrigin origin={msg.origin} />
            <ChatResourceGallery chatId={chatId} resources={msg.resources} />
            <ChatInlineImageGallery images={msg.images} />
            <Space size={space[1]} align="start" style={{ maxWidth: '100%' }} styles={{ item: { minWidth: 0 } }}>
              <span style={{ display: 'flex', minWidth: 0, flexDirection: 'column', alignItems: 'flex-start', gap: space[1] }}>
                <ChatUserSessionPromptTags references={userPromptReferences} />
                <ChatSessionPromptTags references={chatPrompt.references} />
                <ChatSkillPromptTag name={msg.skillName} />
                {promptText && <span data-chat-search-text><ChatAgentMentionText text={promptText} mentions={promptMentions} createsDevboxChat={createsDevboxChat} /></span>}
              </span>
            </Space>
          </div>
        </TimestampedBubble>
        {feishuRequest !== null && <ChatPromptOriginal text={msg.text} />}
        <ChatMessageAvatar actor={msg.actor} />
      </div>
    );
  }
  if (msg.kind === 'assistant') {
    return (
      <div className={chatMarkdownStyles.assistantReply} style={{ display: 'flex', alignItems: 'flex-start', gap: space[2], fontSize: typography.fontSize.base }}>
        <AgentProviderIcon provider="claude-code" size={12} style={{ color: s.textTertiary }} />
        <TimestampedBubble collapsible={!isLatestAssistant} occurredAt={msg.occurredAt} s={s} style={{ maxWidth: '85%' }}>
          <div
            style={{
              // AI 回复直接落在画布上；左右留白避免折叠裁掉列表序号和焦点环，底部给悬停时间戳。
              padding: `0 ${space[1]}px ${space[2]}px`,
              wordBreak: 'break-word',
            }}
          >
            <ChatMarkdown content={msg.text} semantic={s} chatId={chatId} />
          </div>
        </TimestampedBubble>
      </div>
    );
  }
  if (msg.kind === 'skill') {
    return (
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: space[2] }}>
        <AgentProviderIcon provider="claude-code" size={12} style={{ color: s.textTertiary }} />
        <TimestampedBubble occurredAt={msg.occurredAt} s={s} style={{ width: '85%', maxWidth: 720 }}>
          <SkillDetails chatId={chatId} message={msg} s={s} />
        </TimestampedBubble>
      </div>
    );
  }
  if (msg.kind === 'command') {
    const isUser = msg.role === 'user';
    return (
      <div style={{ display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start', alignItems: 'flex-start', gap: space[2] }}>
        {!isUser && <AgentProviderIcon provider="claude-code" size={12} style={{ color: s.textTertiary }} />}
        <TimestampedBubble collapseTone={isUser ? 'user' : 'default'} occurredAt={msg.occurredAt} s={s} style={{ maxWidth: '85%' }}>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: space[2],
            padding: `${space[2]}px ${space[3]}px`,
            border: `1px solid ${isUser ? 'transparent' : s.borderSecondary}`,
            borderRadius: isUser ? radius.lg : radius.md,
            background: isUser ? s.bgUserBubble : 'transparent',
            color: s.textPrimary,
          }}>
            <Text data-chat-search-text code style={{ color: 'inherit', whiteSpace: 'nowrap' }}>{msg.name}</Text>
            {msg.message !== msg.name && (
              <Text data-chat-search-text ellipsis style={{ color: 'inherit', opacity: 0.78 }}>{msg.message}</Text>
            )}
          </div>
        </TimestampedBubble>
        {isUser && <ChatMessageAvatar actor={msg.actor} />}
      </div>
    );
  }
  if (msg.kind === 'ask-user') {
    return (
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: space[2] }}>
        <AgentProviderIcon provider="claude-code" size={12} style={{ color: s.textTertiary }} />
        <TimestampedBubble collapsible={false} occurredAt={msg.occurredAt} s={s} style={{ width: '85%', maxWidth: 720 }}>
          <AskUserQuestionCard
            taskId={taskId}
            chatId={chatId}
            agentName="Claude"
            interaction={msg.interaction}
            status={msg.status}
            answers={msg.answers}
            readOnly={readOnly}
            onAnswered={onInteractionAnswered}
          />
        </TimestampedBubble>
      </div>
    );
  }
  if (msg.kind === 'activity') return <ClaudeActivityCard activity={msg} chatId={chatId} s={s} />;
  if (msg.kind === 'subagent') {
    return (
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: space[2] }}>
        <AgentProviderIcon provider="claude-code" size={12} style={{ color: s.colorPrimary }} />
        <TimestampedBubble occurredAt={msg.occurredAt} s={s} style={{ width: '85%' }}>
          <SubagentDisclosure subagent={msg} chatId={chatId} s={s} />
        </TimestampedBubble>
      </div>
    );
  }
  if (msg.kind === 'compaction') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: space[2], color: s.textTertiary }}>
        <span style={{ height: 1, flex: 1, background: s.borderSecondary }} />
        <CheckCircleOutlined />
        <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>上下文已压缩</Text>
        <span style={{ height: 1, flex: 1, background: s.borderSecondary }} />
      </div>
    );
  }
  return <ChatTimelineNotice kind={msg.kind} text={msg.text} detail={msg.kind === 'error' ? msg.detail : undefined} occurredAt={msg.occurredAt} s={s} />;
}

function SkillDetails({
  chatId,
  message,
  s,
}: {
  chatId: string;
  message: Extract<ChatMessage, { kind: 'skill' }>;
  s: ReturnType<typeof getSemantic>;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <details
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      style={{ border: `1px solid ${s.borderSecondary}`, borderRadius: radius.md }}
    >
      <summary
        style={{
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          gap: space[2],
          padding: `${space[2]}px ${space[3]}px`,
        }}
      >
        <Text strong>Skill · {message.name}</Text>
        <Text
          type="secondary"
          ellipsis={{ tooltip: message.baseDirectory }}
          style={{ marginLeft: 'auto', maxWidth: '55%', fontSize: typography.fontSize.xs }}
        >
          {message.baseDirectory}
        </Text>
      </summary>
      {expanded && (
        <div style={{ borderTop: `1px solid ${s.borderSecondary}`, padding: `${space[2]}px ${space[3]}px` }}>
          <ChatMarkdown content={message.content} semantic={s} chatId={chatId} />
        </div>
      )}
    </details>
  );
}

function SubagentDisclosure({
  subagent,
  chatId,
  s,
  open,
  onToggle,
  className,
}: {
  subagent: SubagentMessage;
  chatId: string;
  s: ReturnType<typeof getSemantic>;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  className?: string;
}) {
  return (
    <details
      className={['weacon-disclosure', className].filter(Boolean).join(' ')}
      open={open}
      onToggle={(event) => onToggle?.(event.currentTarget.open)}
      style={{
        border: `1px solid ${s.borderSecondary}`,
        borderRadius: radius.md,
        overflow: 'hidden',
      }}
    >
      <summary style={{
        height: 36,
        boxSizing: 'border-box',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        gap: space[2],
        padding: `0 ${space[3]}px`,
        listStyle: 'none',
      }}>
        <BranchesOutlined style={{ color: s.colorPrimary, flex: '0 0 auto' }} />
        {subagent.status === 'running' && <LoadingOutlined spin />}
        <Text strong ellipsis={{ tooltip: subagent.name }} style={{ minWidth: 0, flex: 1 }}>
          {subagent.name}
        </Text>
        <BusinessTag type={subagent.status === 'running' ? 'running' : subagent.status === 'completed' ? 'success' : 'warning'}>
          {subagent.status}
        </BusinessTag>
        <DownOutlined style={{ color: s.textTertiary, fontSize: typography.fontSize.xs }} />
      </summary>
      <div style={{
        maxHeight: 'min(52vh, 520px)',
        overflowY: 'auto',
        borderTop: `1px solid ${s.borderSecondary}`,
        padding: space[3],
        display: 'flex',
        flexDirection: 'column',
        gap: space[3],
      }}>
        {subagent.activities.map((activity) => activity.kind === 'subagent' ? (
          <SubagentConversation key={activity.key} subagent={activity.subagent} chatId={chatId} s={s} />
        ) : activity.kind === 'tool' ? (
          <ToolActivityLine key={activity.key} title={activity.name ?? '工具'} detail={activity.text} s={s} />
        ) : (
          <div key={activity.key} style={{ display: 'flex', alignItems: 'flex-start', gap: space[2] }}>
            <AgentProviderIcon provider="claude-code" size={12} style={{ color: s.textTertiary, marginTop: space[1] }} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <ChatMarkdown content={activity.text} semantic={s} chatId={chatId} />
            </div>
          </div>
        ))}
        {subagent.activities.length === 0 && (
          <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>等待 subagent 输出…</Text>
        )}
      </div>
    </details>
  );
}

function SubagentConversation({
  subagent,
  chatId,
  s,
}: {
  subagent: SubagentMessage;
  chatId: string;
  s: ReturnType<typeof getSemantic>;
}) {
  return (
    <details style={{ borderLeft: `2px solid ${s.borderSecondary}`, paddingLeft: space[3] }}>
      <summary style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: space[2] }}>
        {subagent.status === 'running' && <LoadingOutlined spin />}
        <Text strong ellipsis style={{ minWidth: 0 }}>{subagent.name}</Text>
        <BusinessTag type={subagent.status === 'running' ? 'running' : subagent.status === 'completed' ? 'success' : 'warning'}>{subagent.status}</BusinessTag>
      </summary>
      <div style={{ marginTop: space[2] }}>
        {subagent.activities.filter((activity) => activity.kind !== 'subagent').map((activity) => (
          <ChatMarkdown key={activity.key} content={activity.text} semantic={s} chatId={chatId} />
        ))}
      </div>
    </details>
  );
}
