'use client';

import { useExternalSessionRefresh } from './lib/useExternalSessionRefresh';
import { usePageEventSource } from './lib/usePageEventSource';
import { LocalChatComposer } from './components/LocalChatComposer';
import { useChatStartupRecovery } from './components/useChatStartupRecovery';
import { AntigravityModelSelector } from './components/AntigravityModelSelector';
import { DshModelSelector } from './components/DshModelSelector';
import { DshApprovalCard } from './components/DshApprovalCard';
import { AgentProviderIcon } from './components/AgentProviderIcon';

import { ChatMessageOrigin, type MessageOrigin } from './components/ChatMessageOrigin';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent, KeyboardEvent, ReactNode } from 'react';
import { App, Button, Dropdown, Empty, Image, Space, Spin, Switch, Tooltip, Typography } from 'antd';
import type { InputRef } from 'antd';
import {
  BranchesOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  ExclamationCircleOutlined,
  FileSyncOutlined,
  GlobalOutlined,
  LoadingOutlined,
  ThunderboltOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { withBase } from './lib/basePath';
import { useReadChatCompletions } from './lib/NotificationContext';
import { ChatHistoryPreviewError, ChatHistoryPreviewRefresh } from './components/ChatHistoryPreviewControls';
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
import { userSessionDisplayText } from './lib/userReferencePrompt.mjs';
import { parseObserverPrompt } from './lib/observerPrompt';
import { parseFeishuCurrentRequest } from '@/module/user-bot-gateway/bot-prompt-context';
import { agentMentionToken, assertNoSelfChatMention, chatMentionDisplayText, pruneChatMentions, SELF_CHAT_REFERENCE_ERROR } from './lib/chatMentions.mjs';
import { replacePastedTaskChatUrl } from './lib/chatMentionPaste.mjs';
import { buildChatMessageLink, getChatMessageId, removeChatMessageId } from './lib/chatMessageLink.mjs';
import {
  acknowledgePendingUser,
  canonicalUserCount,
  confirmedPendingUser,
  compareChatEvents,
  failPendingUser,
  isConfirmedLocalSubmission,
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
  AskUserQuestionCard,
  type AskUserAnswers,
  type AskUserInteraction,
  type AskUserStatus,
} from './components/AskUserQuestionCard';
import { CODEX_COMPOSER_COMMANDS } from './tasks-composer-options';
import { CodexModelEffortSelector } from './tasks-codex-model-effort-selector';
import { CodexApiModelSelector } from './components/CodexApiModelSelector';
import { TraeXModelEffortSelector } from './tasks-traex-model-effort-selector';
import { codexDisplaySelection } from './tasks-codex-model-options';
import { traexDisplaySelection, traexModelOptions } from './tasks-traex-model-options';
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
import { ChatModelCapacityError, useChatCapacityRetry } from './components/ChatModelCapacityError';
import { ChatTimelineNotice } from './components/ChatTimelineNotice';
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
import { ChatWorkingDirectoryBar } from './components/ChatWorkingDirectoryBar';
import { ChatMessageActions, TimestampedBubble } from './components/ChatTimestamp';
import { VirtualChatList } from './components/VirtualChatList';
import { ChatSearchTarget } from './components/ChatSearchContext';
import type { ChatSearchHistoryState } from './components/useChatSearch';
import { ChatOperationGroup, chatOperationItemGap, useChatOperationExpansion } from './components/ChatOperationGroup';
import { groupChatOperations, type GroupedChatListItem } from './lib/chatOperationGroups';
import { buildChatHistoryEntries } from './lib/chatHistoryEntries';
import { ChatUserSessionPromptTags, ChatSessionPromptTags, parseChatSessionPrompt } from './components/ChatSessionPrompt';
import { ChatMarkdown } from './components/ChatMarkdown';
import chatMarkdownStyles from './components/ChatMarkdown.module.css';
import { ChatInlineImageGallery, extractChatInlineImages, inlineImagesWithoutResources, type ChatInlineImage } from './components/ChatInlineImages';
import { ChatContextIndicator } from './components/ChatContextIndicator';
import { ToolActivityLine } from './components/ToolActivityLine';
import { compactionStatus, terminalChatActionStatuses } from './chat-compaction-state';
import { chatNoticeDetail, chatTurnNotice, type ChatTurnNotice } from './lib/chatTurnNotice';
import { AgentChatDispatchCards, mergeAgentDispatchMessages, useAgentChatDispatches } from './components/AgentChatDispatches';
import { ChatSubagentResultCard, parseSubagentResult } from './components/ChatSubagentResult';
import { isAgentInjectedUserMessage, isHiddenAppServerUserMessage } from './lib/appServerMessageRole.mjs';
import { appServerUserMessageGroups, redundantAppServerStarts } from './lib/appServerUserMessages.mjs';
import { acceptUserMessage, reconcileAcceptedUserMessages } from './lib/acceptedUserMessages.mjs';
import { ShellResumeButton } from './components/ShellResumeButton';
import { ChatSessionId } from './components/ChatSessionId';
import {
  AppServerSubagentDisclosure,
  type AppServerSubagent,
} from './components/AppServerSubagentDock';
import { selectCodexSubagents, selectTraexSubagents } from './lib/appServerSubagents.mjs';
import { type ComposerMention, insertComposerIndent, useChatComposerDraft, useChatQueryHistory, useTaskWorkingDirectory } from './tasks-chat-composer-state';
import { ADD_PATH_TO_CHAT_EVENT, type AddPathToChatRequest } from './lib/chatComposerEvents';
import { codexViewImageResourcePath as appServerViewImageResourcePath, mergeToolResourcePath } from './lib/toolResource.mjs';
import {
  CHAT_QUEUE_DISPATCH_DEFERRED,
  CHAT_QUEUE_DISPATCH_FAILED,
  CHAT_QUEUE_DISPATCH_SENT,
  chatDraftDisposition,
  chatSendError,
  isActiveTurnConflict,
} from './lib/chatQueueDispatch.mjs';

const { Text } = Typography;

interface AppServerItem {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number;
  status?: string;
  name?: string;
  tool?: string;
  server?: string;
  query?: string;
  [key: string]: unknown;
}

interface AppServerEvent {
  weaconActor?: ChatMessageActor;
  weaconOrigin?: MessageOrigin;
  weaconMessageId?: string;
  type?: string;
  thread_id?: string;
  item?: AppServerItem;
  error?: unknown;
  method?: string;
  params?: Record<string, unknown>;
  [key: string]: unknown;
}

interface ComposerCommand {
  name: string;
  description: string;
  kind: string;
}

interface ComposerModel {
  id?: string;
  model?: string;
  modelProviderId?: string | null;
  displayName?: string;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string; description?: string }>;
}

interface MentionItem extends SkillOriginInput {
  kind: ComposerCategory;
  id: string;
  label: string;
  agentConfigId?: number;
  agentScope?: 'personal' | 'team';
  teamId?: number;
  name?: string;
  detail?: string;
  description?: string;
  enabled?: boolean;
  userId?: string;
  email?: string | null;
  chatId?: string;
  provider?: string;
  requirementName?: string;
  mentionOrder?: number;
  createdAt?: string;
}

type ComposerOption =
  | { key: string; type: 'command'; command: ComposerCommand }
  | { key: string; type: 'mention'; mention: MentionItem }
  | { key: string; type: 'model'; label: string; modelId: string; modelProviderId?: string; defaultEffort?: string };

interface RawChatEvent {
  callbackId?: number;
  actionId?: string;
  createdAt?: string;
  receivedOrder: number;
  stage: string;
  payload: {
    actor?: ChatMessageActor;
  origin?: MessageOrigin;
    seq?: number;
    text?: string;
    event?: AppServerEvent;
    stream?: string;
    error?: unknown;
    interaction?: AskUserInteraction;
    requestId?: string;
    answers?: AskUserAnswers;
    [key: string]: unknown;
  };
}

type ActivityCategory = 'subagent' | 'skill' | 'command' | 'file' | 'mcp' | 'web' | 'reasoning' | 'tool';
type ActivityStatus = 'running' | 'success' | 'error';
type AppServerCollaborationMode = 'default' | 'plan';

interface QueuedChatMessage {
  origin?: MessageOrigin;
  id: string;
  text: string;
  blocked?: boolean;
  status?: string;
  resources: ChatResource[];
  mentions: ComposerMention[];
  collaborationTarget: CollaborationTarget | null;
  cwdRepo?: string;
  cwdPath: string;
  fullAccess: boolean;
}

interface PendingUserMessage {
  requestId: string;
  baselineUserCount: number;
  text: string;
  resources: ChatResource[];
  mentions: ComposerMention[];
  status: 'sending' | 'failed';
}

const APP_SERVER_COLLABORATION_MODE_META: Record<AppServerCollaborationMode, {
  label: string;
  description: string;
  color: string;
  background: string;
  border: string;
}> = {
  default: {
    label: 'Default',
    description: '直接执行任务',
    color: 'var(--bx-text-secondary)',
    background: 'var(--bx-bg-subtle)',
    border: 'var(--bx-border)',
  },
  plan: {
    label: 'Plan',
    description: '先制定计划，再按计划推进',
    color: 'var(--bx-color-accent)',
    background: 'var(--bx-color-accent-soft)',
    border: 'var(--bx-control-focus-border)',
  },
};
const APP_SERVER_COLLABORATION_MODES: AppServerCollaborationMode[] = ['default', 'plan'];

interface MessageBase {
  actor?: ChatMessageActor;
  origin?: MessageOrigin;
  key: string;
  occurredAt?: string;
  threadId?: string;
  nativeMessageIds?: string[];
  clientMessageIds?: string[];
  localSubmission?: boolean;
  nativeResourceSnapshot?: boolean;
  native?: boolean;
}

type ChatMessage =
  | (MessageBase & { kind: 'user'; text: string; images?: ChatInlineImage[]; resources?: ChatResource[]; mentions?: ComposerMention[]; observer?: boolean; actionId?: string })
  | (MessageBase & { kind: 'assistant'; text: string; messageId?: string })
  | (MessageBase & { kind: 'image'; images: ChatInlineImage[]; role: 'user' | 'assistant' })
  | (MessageBase & {
      kind: 'activity';
      category: ActivityCategory;
      title: string;
      summary?: string;
      detail?: string;
      resourcePath?: string;
      status: ActivityStatus;
      sourceItem?: Record<string, unknown>;
    })
  | (MessageBase & { kind: 'compaction'; status: ActivityStatus })
  | (MessageBase & { kind: 'thread-status'; status: 'running' | 'completed' | 'failed' })
  | (MessageBase & { kind: 'queue-status'; state: 'queued' | 'waiting'; position?: number; message?: string; elapsedSeconds: number })
  | (MessageBase & { kind: 'ask-user'; interaction: AskUserInteraction; status: AskUserStatus; answers?: AskUserAnswers })
  | (MessageBase & (ChatTurnNotice | { kind: 'warning' | 'diagnostic'; text: string }));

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
  if (event.stage === 'interaction-cleared' && event.payload.requestId) {
    return `interaction-cleared:${event.payload.requestId}`;
  }
  const item = event.payload.event?.item;
  return [
    event.actionId ?? 'unknown-action',
    event.payload.seq ?? event.receivedOrder,
    event.stage,
    event.payload.event?.type ?? event.payload.stream ?? '',
    item?.id ?? '',
  ].join(':');
}

function compareEvents(left: RawChatEvent, right: RawChatEvent): number {
  return compareChatEvents(left, right);
}

function mergeEvents(current: RawChatEvent[], incoming: RawChatEvent[]): RawChatEvent[] {
  const merged = new Map<string, RawChatEvent>();
  for (const event of [...current, ...incoming]) {
    const key = eventIdentity(event);
    const previous = merged.get(key);
    merged.set(key, previous ? { ...previous, ...event, payload: { ...previous.payload, ...event.payload } } : event);
  }
  return [...merged.values()].sort(compareEvents);
}

function stringifyDetail(value: unknown): string | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function itemLabel(item: AppServerItem): string {
  return [item.type, item.name, item.tool, item.server].filter((value): value is string => typeof value === 'string').join(' ').toLowerCase();
}

function classifyActivity(item: AppServerItem): ActivityCategory {
  const label = itemLabel(item);
  if (/sub.?agent|collab|spawn_agent|send_message|followup_task|wait_agent|interrupt_agent|list_agents/.test(label)) return 'subagent';
  if (/skill/.test(label)) return 'skill';
  if (item.type === 'command_execution') return 'command';
  if (item.type === 'file_change') return 'file';
  if (item.type === 'mcp_tool_call' || /mcp/.test(label)) return 'mcp';
  if (item.type === 'web_search' || /web.?search/.test(label)) return 'web';
  if (item.type === 'reasoning') return 'reasoning';
  return 'tool';
}

function activityTitle(category: ActivityCategory, item: AppServerItem, providerName: string): string {
  const toolName = item.name || item.tool;
  if (category === 'subagent') return toolName ? `Subagent · ${toolName}` : 'Subagent 协作';
  if (category === 'skill') return toolName ? `Skill · ${toolName}` : 'Skill 工作流';
  if (category === 'command') return item.command || '执行命令';
  if (category === 'file') return '文件变更';
  if (category === 'mcp') return toolName ? `MCP · ${toolName}` : 'MCP 工具调用';
  if (category === 'web') return item.query ? `搜索 · ${item.query}` : '网络搜索';
  if (category === 'reasoning') return '思考过程';
  return toolName || item.type || `${providerName} 活动`;
}

function activitySummary(category: ActivityCategory, item: AppServerItem): string | undefined {
  if (category === 'command' && item.exit_code != null) return `退出码 ${item.exit_code}`;
  if (typeof item.status === 'string') return item.status;
  if (category === 'subagent') {
    const target = item.target ?? item.agent_id ?? item.agentId;
    if (typeof target === 'string') return target;
  }
  return undefined;
}

function activityDetail(category: ActivityCategory, item: AppServerItem): string | undefined {
  if (category === 'command') return stringifyDetail(item.aggregated_output);
  if (category === 'reasoning' && item.text) return item.text;
  const { id: _id, type: _type, status: _status, name: _name, tool: _tool, server: _server, ...detail } = item;
  return Object.keys(detail).length ? stringifyDetail(detail) : undefined;
}

function normalizeAppServerItem(raw: Record<string, unknown>): AppServerItem {
  const typeMap: Record<string, string> = {
    agentMessage: 'agent_message',
    commandExecution: 'command_execution',
    fileChange: 'file_change',
    mcpToolCall: 'mcp_tool_call',
    webSearch: 'web_search',
    collabToolCall: 'collab_tool_call',
    contextCompaction: 'context_compaction',
    userMessage: 'user_message',
  };
  const contentText = Array.isArray(raw.content)
    ? raw.content
      .map((part) => {
        if (!part || typeof part !== 'object') return '';
        const record = part as Record<string, unknown>;
        return ['input_text', 'output_text', 'text'].includes(String(record.type ?? ''))
          ? String(record.text ?? '')
          : '';
      })
      .filter(Boolean)
      .join('\n')
    : '';
  return {
    ...raw,
    type: typeMap[String(raw.type ?? '')] ?? String(raw.type ?? ''),
    text: typeof raw.text === 'string' ? raw.text : contentText,
    aggregated_output: typeof raw.aggregatedOutput === 'string' ? raw.aggregatedOutput : undefined,
    exit_code: typeof raw.exitCode === 'number' ? raw.exitCode : undefined,
  };
}

function normalizeAppServerEvent(event: AppServerEvent): AppServerEvent {
  if (!event.method) return event;
  const params = event.params ?? {};
  if (event.method === 'item/started' || event.method === 'item/completed') {
    const rawItem = params.item && typeof params.item === 'object' ? params.item as Record<string, unknown> : {};
    return {
      type: event.method === 'item/started' ? 'item.started' : 'item.completed',
      item: normalizeAppServerItem(rawItem),
      thread_id: typeof params.threadId === 'string' ? params.threadId : undefined,
    };
  }
  return { type: event.method, thread_id: typeof params.threadId === 'string' ? params.threadId : undefined };
}

function reduceAppServerEvents(events: RawChatEvent[], providerName: string): ChatMessage[] {
  const streamingAssistantIndexes = new Map<string, number>();
  const messages: ChatMessage[] = [];
  const activityIndexes = new Map<string, number>();
  const terminalErrorIndexes = new Map<string, number>();
  const fallbackErrors = new Map<string, string[]>();
  const interactionIndexes = new Map<string, number>();
  const queueIndexes = new Map<string, number>();
  const queueTerminalSeqs = new Map<string, number>();
  const modernCompactionActions = new Set(events.flatMap((row) => {
    const raw = row.payload.event;
    const item = raw?.params?.item;
    return item && typeof item === 'object' && (item as AppServerItem).type === 'contextCompaction' && row.actionId
      ? [row.actionId]
      : [];
  }));
  // A provider terminal callback is authoritative for the whole turn. Some
  // app-server versions omit item/completed for an automatic compaction, so do
  // not leave its earlier item/started spinner alive after chat-done/failed.
  const terminalActions = terminalChatActionStatuses(events);
  const sortedEvents = [...events].sort(compareEvents);
  const userGroups = appServerUserMessageGroups(sortedEvents);
  const userRows = new Map(userGroups.map((group) => [group.row, group]));
  const canonicalRows = new Map(userGroups.filter((group) => group.canonical).map((group) => [group.canonical, group]));
  const nativeResourceSnapshots = new Map<string, ChatResource[]>();
  for (const row of sortedEvents) {
    if (row.payload.native !== true || !Array.isArray(row.payload.resources) || typeof row.payload.sessionId !== 'string') continue;
    for (const id of [row.payload.nativeMessageId, row.payload.messageId]) {
      if (typeof id === 'string') nativeResourceSnapshots.set(JSON.stringify([row.payload.sessionId, id]), row.payload.resources as ChatResource[]);
    }
  }
  const redundantStarts = redundantAppServerStarts(sortedEvents, userGroups);

  for (const row of sortedEvents) {
    const eventKey = eventIdentity(row);
    if (row.stage === 'interaction-request' && row.payload.interaction?.type === 'ask-user-question') {
      const interaction = row.payload.interaction;
      const existingIndex = interactionIndexes.get(interaction.requestId);
      const message: ChatMessage = {
        key: `interaction:${interaction.toolUseId}`,
        kind: 'ask-user',
        interaction,
        status: 'pending',
        occurredAt: row.createdAt ?? interaction.createdAt,
      };
      if (existingIndex == null) {
        interactionIndexes.set(interaction.requestId, messages.length);
        messages.push(message);
      } else {
        messages[existingIndex] = message;
      }
      continue;
    }
    if (row.stage === 'interaction-resolved' && row.payload.requestId) {
      const existingIndex = interactionIndexes.get(row.payload.requestId);
      const existing = existingIndex == null ? null : messages[existingIndex];
      if (existingIndex != null && existing?.kind === 'ask-user') {
        messages[existingIndex] = { ...existing, status: 'answered', answers: row.payload.answers };
      }
      continue;
    }
    if (row.stage === 'interaction-cleared' && row.payload.requestId) {
      const existingIndex = interactionIndexes.get(row.payload.requestId);
      const existing = existingIndex == null ? null : messages[existingIndex];
      if (existingIndex != null && existing?.kind === 'ask-user') {
        messages[existingIndex] = { ...existing, status: 'stale' };
      }
      continue;
    }
    if (row.stage === 'started') {
      if (redundantStarts.has(row)) continue;
      if (isConfirmedLocalSubmission(row, events)) continue;
      const text = String(row.payload.text ?? '').trim();
      if (isHiddenAppServerUserMessage(text)) continue;
      const mentions = Array.isArray(row.payload.mentions) ? row.payload.mentions as ComposerMention[] : [];
      const nativeGroup = canonicalRows.get(row);
      const thread = typeof row.payload.sessionId === 'string' ? row.payload.sessionId : nativeGroup?.threadId;
      const snapshotIds = [...(nativeGroup?.attributionMatched ? nativeGroup.ids : []),
        row.payload.nativeMessageId, row.payload.messageId];
      const snapshot = thread ? snapshotIds.filter((id): id is string => typeof id === 'string')
        .map((id) => nativeResourceSnapshots.get(JSON.stringify([thread, id])))
        .find((value) => value !== undefined) : undefined;
      const resources = snapshot ?? (Array.isArray(row.payload.resources) ? row.payload.resources as ChatResource[] : []);
      const nativeImages = extractChatInlineImages(nativeGroup?.events);
      const images = nativeGroup?.attributionMatched ? inlineImagesWithoutResources(nativeImages, resources) : nativeImages;
      const actor = nativeGroup && !nativeGroup.attributionMatched
        ? nativeGroup.row.payload.actor ?? nativeGroup.events.find((event: AppServerEvent) => event.weaconActor)?.weaconActor
        : row.payload.actor;
      const origin = nativeGroup && !nativeGroup.attributionMatched
        ? nativeGroup.row.payload.origin ?? nativeGroup.events.find((event: AppServerEvent) => event.weaconOrigin)?.weaconOrigin
        : row.payload.origin;
      if (text || resources.length || images.length) messages.push({ key: `${eventKey}:user`, kind: 'user', actor, origin, text, images, resources, mentions, actionId: row.actionId, occurredAt: row.createdAt,
        native: row.payload.native === true || snapshot !== undefined, threadId: thread,
        nativeResourceSnapshot: snapshot !== undefined || row.payload.native === true && Array.isArray(row.payload.resources),
        localSubmission: row.payload.localSubmission === true,
        clientMessageIds: [...new Set([row.payload.messageId, ...(nativeGroup?.clientIds ?? [])].filter((id): id is string => typeof id === 'string'))],
        nativeMessageIds: canonicalRows.get(row)?.ids ?? [row.payload.nativeMessageId, row.payload.messageId].filter((id): id is string => typeof id === 'string') });
      continue;
    }
    if (row.stage === 'chat-failed') {
      const failureKey = row.actionId ?? eventKey;
      const notice: ChatMessage = {
        key: `${failureKey}:error`,
        ...chatTurnNotice(row.payload, `${providerName} 对话失败`),
        occurredAt: row.createdAt,
      };
      const existingIndex = terminalErrorIndexes.get(failureKey);
      if (existingIndex == null) {
        terminalErrorIndexes.set(failureKey, messages.length);
        messages.push(notice);
      } else {
        messages[existingIndex] = notice;
      }
      continue;
    }
    if (row.stage !== 'progress') continue;
    if (row.payload.stream === 'stderr') {
      const text = String(row.payload.text ?? '').trim();
      if (text) messages.push({ key: `${eventKey}:stderr`, kind: 'diagnostic', text, occurredAt: row.createdAt });
      continue;
    }

    const rawEvent = row.payload.event;
    if (!rawEvent) continue;
    if (rawEvent.method === 'queue/status') {
      if (row.actionId && terminalActions.has(row.actionId)) continue;
      const params = rawEvent.params ?? {};
      const queueId = row.actionId ?? (typeof params.turnId === 'string' ? params.turnId : eventKey);
      const seq = typeof row.payload.seq === 'number' ? row.payload.seq : -1;
      if (seq <= (queueTerminalSeqs.get(queueId) ?? -1)) continue;
      const existingIndex = queueIndexes.get(queueId);
      const state = String(params.state ?? '');
      if (state === 'ready') {
        queueTerminalSeqs.set(queueId, seq);
        if (existingIndex != null) {
          const existing = messages[existingIndex];
          if (existing?.kind === 'queue-status') messages[existingIndex] = { ...existing, elapsedSeconds: -1 };
        }
        continue;
      }
      if (state !== 'queued' && state !== 'waiting') continue;
      const queueMessage: ChatMessage = {
        key: `queue:${queueId}`,
        kind: 'queue-status',
        state,
        position: typeof params.position === 'number' ? params.position : undefined,
        message: typeof params.message === 'string' ? params.message : undefined,
        elapsedSeconds: typeof params.elapsedSeconds === 'number' ? params.elapsedSeconds : 0,
        threadId: typeof params.threadId === 'string' ? params.threadId : undefined,
        occurredAt: row.createdAt,
      };
      if (existingIndex == null) {
        queueIndexes.set(queueId, messages.length);
        messages.push(queueMessage);
      } else {
        messages[existingIndex] = queueMessage;
      }
      continue;
    }
    const event = normalizeAppServerEvent(rawEvent);
    const userGroup = userRows.get(row);
    const normalUser = event.item?.type === 'user_message'
      && !isAgentInjectedUserMessage(event.item.text) && !isHiddenAppServerUserMessage(event.item.text);
    if (normalUser && !userGroup) continue;
    const inlineImages = extractChatInlineImages(normalUser ? userGroup?.events : rawEvent);
    if (inlineImages.length && !normalUser) {
      const rawItem = rawEvent.item
        ?? (rawEvent.params?.item && typeof rawEvent.params.item === 'object'
          ? rawEvent.params.item as AppServerItem
          : undefined);
      messages.push({
        key: `${eventKey}:images`,
        kind: 'image',
        actor: row.payload.actor ?? rawEvent.weaconActor, origin: row.payload.origin ?? rawEvent.weaconOrigin,
        images: inlineImages,
        role: rawEvent.type === 'user' || rawItem?.type === 'userMessage' || rawItem?.type === 'user_message' || rawItem?.role === 'user'
          ? 'user'
          : 'assistant',
        occurredAt: row.createdAt,
      });
    }
    const eventThreadId = event.thread_id ?? rawEvent.thread_id;
    if (event.type === 'warning' || event.type === 'configWarning') {
      const params = rawEvent.params ?? {};
      const text = String(params.message ?? params.summary ?? rawEvent.text ?? `${providerName} 运行警告`).trim();
      if (text) messages.push({ key: `${eventKey}:warning`, kind: 'warning', text, occurredAt: row.createdAt });
      continue;
    }
    if (rawEvent.method === 'turn/started' || rawEvent.method === 'turn/completed') {
      const turn = rawEvent.params?.turn && typeof rawEvent.params.turn === 'object' ? rawEvent.params.turn as Record<string, unknown> : {};
      if (rawEvent.method === 'turn/started') {
        const queueId = row.actionId ?? (typeof turn.id === 'string' ? turn.id : eventKey);
        const seq = typeof row.payload.seq === 'number' ? row.payload.seq : -1;
        queueTerminalSeqs.set(queueId, Math.max(seq, queueTerminalSeqs.get(queueId) ?? -1));
        const queueIndex = queueIndexes.get(queueId);
        if (queueIndex != null) {
          const queued = messages[queueIndex];
          if (queued?.kind === 'queue-status') messages[queueIndex] = { ...queued, elapsedSeconds: -1 };
        }
      }
      const status = rawEvent.method === 'turn/started'
        ? 'running'
        : turn.status === 'failed' || turn.status === 'interrupted'
          ? 'failed'
          : 'completed';
      messages.push({ key: `${eventKey}:thread-status`, kind: 'thread-status', status, threadId: eventThreadId, occurredAt: row.createdAt });
      continue;
    }
    if (event.type === 'raw') {
      const text = String(event.text ?? '').trim();
      if (text) messages.push({ key: `${eventKey}:raw`, kind: 'assistant', text, occurredAt: row.createdAt });
      continue;
    }
    if (event.type === 'turn.failed') {
      const notice = chatTurnNotice(event, `${providerName} 执行失败`);
      if (row.payload.native !== true && row.actionId && terminalActions.get(row.actionId) === 'error') {
        if (event.error != null && notice.kind === 'error') {
          fallbackErrors.set(row.actionId, [...(fallbackErrors.get(row.actionId) ?? []), notice.text]);
        }
      } else {
        messages.push({ key: `${eventKey}:turn-error`, ...notice, occurredAt: row.createdAt });
      }
      continue;
    }
    if (event.type === 'thread/compacted') {
      if (row.actionId && modernCompactionActions.has(row.actionId)) continue;
      messages.push({ key: `${eventKey}:compaction`, kind: 'compaction', status: 'success', occurredAt: row.createdAt });
      continue;
    }
    if (event.type !== 'item.started' && event.type !== 'item.completed' && event.type !== 'item.updated') continue;

    const item = event.item;
    if (!item) continue;
    if (item.type === 'context_compaction') {
      const compactionKey = item.id ? `${row.actionId ?? 'turn'}:${item.id}` : `${eventKey}:compaction`;
      const status: ActivityStatus = compactionStatus(event.type, row.actionId, terminalActions, item.status);
      const existingIndex = activityIndexes.get(compactionKey);
      const compaction: ChatMessage = { key: compactionKey, kind: 'compaction', status, occurredAt: row.createdAt };
      if (existingIndex == null) {
        activityIndexes.set(compactionKey, messages.length);
        messages.push(compaction);
      } else {
        messages[existingIndex] = compaction;
      }
      continue;
    }
    if (item.type === 'agent_message') {
      if (row.payload.protocol === 'acp-v1' && item.id && item.text != null) {
        const key = `${row.actionId ?? 'native'}:${item.id}`;
        const index = streamingAssistantIndexes.get(key);
        const previous = index == null ? undefined : messages[index];
        const text = item.textDelta === true && previous?.kind === 'assistant' ? previous.text + item.text : item.text;
        const entry: ChatMessage = { key: `agy:${key}`, kind: 'assistant', text, messageId: item.id, threadId: eventThreadId, occurredAt: row.createdAt };
        if (index == null) { streamingAssistantIndexes.set(key, messages.length); messages.push(entry); }
        else messages[index] = entry;
        continue;
      }
      if (event.type === 'item.completed' && item.text?.trim()) {
        messages.push({ key: `${eventKey}:assistant`, kind: 'assistant', text: item.text, messageId: item.id, threadId: eventThreadId, occurredAt: row.createdAt });
      }
      continue;
    }
    if (item.type === 'user_message') {
      const text = item.text?.trim();
      if (isHiddenAppServerUserMessage(text)) continue;
      if (text && isAgentInjectedUserMessage(text)) {
        if (event.type === 'item.completed') {
          messages.push({ key: `${eventKey}:agent-injected`, kind: 'assistant', text, messageId: item.id, threadId: eventThreadId, occurredAt: row.createdAt });
        }
        continue;
      }
      if (userGroup && !userGroup.canonical && (userGroup.text || inlineImages.length)) {
        const submission = userGroup.submission?.payload;
        const snapshot = userGroup.ids.map((id: string) => nativeResourceSnapshots.get(JSON.stringify([userGroup.threadId, id])))
          .find((value: ChatResource[] | undefined) => value !== undefined);
        const resources = snapshot ?? (Array.isArray(submission?.resources) ? submission.resources as ChatResource[] : []);
        messages.push({ key: userGroup.key, kind: 'user', actor: userGroup.row.payload.actor ?? userGroup.row.payload.event?.weaconActor,
          origin: userGroup.row.payload.origin ?? userGroup.row.payload.event?.weaconOrigin, text: userGroup.text,
          resources, mentions: Array.isArray(submission?.mentions) ? submission.mentions as ComposerMention[] : [],
          images: snapshot || userGroup.attributionMatched ? inlineImagesWithoutResources(inlineImages, resources) : inlineImages,
          nativeResourceSnapshot: snapshot !== undefined, clientMessageIds: userGroup.clientIds,
          native: true, nativeMessageIds: userGroup.ids.filter((id: unknown): id is string => typeof id === 'string'),
          threadId: userGroup.threadId, occurredAt: userGroup.occurredAt });
      }
      continue;
    }

    const category = classifyActivity(item);
    const activityKey = item.id ? `${row.actionId ?? 'turn'}:${item.id}` : `${eventKey}:activity`;
    const status: ActivityStatus =
      event.type === 'item.started'
        ? 'running'
        : (item.exit_code != null && item.exit_code !== 0) || item.status === 'failed'
          ? 'error'
          : 'success';
    const activity: ChatMessage = {
      key: activityKey,
      kind: 'activity',
      category,
      title: activityTitle(category, item, providerName),
      summary: activitySummary(category, item),
      detail: activityDetail(category, item),
      resourcePath: appServerViewImageResourcePath(item),
      status,
      sourceItem: item,
      threadId: eventThreadId,
      occurredAt: row.createdAt,
    };
    const existingIndex = activityIndexes.get(activityKey);
    if (existingIndex == null) {
      activityIndexes.set(activityKey, messages.length);
      messages.push(activity);
    } else {
      const previous = messages[existingIndex];
      messages[existingIndex] = previous.kind === 'activity'
        ? {
            ...previous,
            ...activity,
            detail: activity.detail ?? previous.detail,
            resourcePath: mergeToolResourcePath(previous.resourcePath, activity.resourcePath),
            occurredAt: previous.occurredAt ?? activity.occurredAt,
          }
        : activity;
    }
  }
  for (const [actionId, details] of fallbackErrors) {
    const index = terminalErrorIndexes.get(actionId);
    if (index == null) continue;
    const notice = messages[index];
    if (notice.kind === 'error') messages[index] = { ...notice, detail: chatNoticeDetail(notice.text, ...details, notice.detail) };
  }
  return reconcileAcceptedUserMessages(messages, events);
}

type AppServerListItem = GroupedChatListItem<ChatMessage>;

const APP_SERVER_PROVIDER = { Codex: 'codex', TraeX: 'traex', Pi: 'pi', 'DeepSeek Harness': 'dsh', Antigravity: 'antigravity' } as const;

interface AppServerChatPanelProps {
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
  repos: string[];
  initialRunning?: boolean;
  initialRunState?: 'idle' | 'running' | 'stale';
  onChatCreated?: (chatId: string) => void;
  onRunningChange?: (chatId: string, running: boolean) => void;
  onTitleChange?: (chatId: string, title: string) => void;
  onChatSelect?: (chatId: string, taskId?: string) => void;
  conversationHref?: string;
  readOnly?: boolean;
  historyPreview?: boolean;
  liveReadOnly?: boolean;
  externalSession?: boolean;
  desktopOnly?: boolean;
  fixedWorkingDirectory?: boolean;
  providerName?: 'Codex' | 'TraeX' | 'Pi' | 'DeepSeek Harness' | 'Antigravity';
}

export default function AppServerChatPanel({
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
  onChatCreated,
  onRunningChange,
  onTitleChange,
  onChatSelect,
  conversationHref,
  readOnly = false,
  historyPreview = false,
  liveReadOnly = false,
  externalSession = false,
  desktopOnly = false,
  fixedWorkingDirectory = false,
  providerName = 'Codex',
}: AppServerChatPanelProps) {
  const provider = APP_SERVER_PROVIDER[providerName];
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
  const [pendingUser, setPendingUser] = useState<PendingUserMessage[]>([]);
  const { items: messageQueue, pending: pendingQueue, forgetPending, refresh: refreshMessageQueue, enqueue: enqueueMessage, remove: removeQueuedMessage, retry: retryQueuedMessage } = usePersistentChatMessageQueue<QueuedChatMessage>(chatId, !externalSession);
  const [loading, setLoading] = useState(false);
  const [searchHistoryState, setSearchHistoryState] = useState<ChatSearchHistoryState>('loading');
  const [running, setRunning] = useState(initialRunning);
  const [compactRequested, setCompactRequested] = useState(false);
  const [stale, setStale] = useState(initialRunState === 'stale');
  const [stopping, setStopping] = useState(false);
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
  const [commands, setCommands] = useState<ComposerCommand[]>(() => CODEX_COMPOSER_COMMANDS.filter((command) => presentation === 'main' || !['new', 'fork'].includes(command.name)).map((command) => ({ ...command })));
  const [models, setModels] = useState<ComposerModel[]>([]);
  // All app-server providers resolve attachment IDs on the Agent. Images are
  // passed as native visual input; generic files are exposed as guarded local
  // paths for the model to inspect with its tools.
  const supportsImages = providerName === 'Codex' || providerName === 'TraeX' || providerName === 'Pi' || providerName === 'DeepSeek Harness' || providerName === 'Antigravity';
  const [settings, setSettings] = useState<Record<string, string>>({});
  const collaborationModeRevision = useRef(0);
  const [defaultModel, setDefaultModel] = useState('');
  const [defaultModelProviderId, setDefaultModelProviderId] = useState<string>();
  const [defaultEffort, setDefaultEffort] = useState<string>();
  const [currentModel, setCurrentModel] = useState<string>();
  const [currentEffort, setCurrentEffort] = useState<string>();
  const [modelRequest, setModelRequest] = useState<{ sequence: number; model?: string; modelProviderId?: string }>({ sequence: 0 });
  const [modelSaving, setModelSaving] = useState(false);
  const modelSavingRef = useRef(false);
  const { cwdPath: rememberedCwdPath, setCwdPath, rememberWorkingDirectory, hydrated: cwdHydrated } = useTaskWorkingDirectory(taskId);
  const [directoryReadyChatId, setDirectoryReadyChatId] = useState<string | null>(null);
  const cwdPath = fixedWorkingDirectory ? '.' : rememberedCwdPath;
  const composerIdentity = `${chatId}:${cwdPath}`;
  const activeComposerIdentity = useRef(composerIdentity);
  activeComposerIdentity.current = composerIdentity;
  // Chat cwdPath is always rooted at task/worktree; a repo is explicit in cwdPath.
  const cwdRepo = undefined;
  const [sessionInitialized, setSessionInitialized] = useState(false);
  const [mentionItems, setMentionItems] = useState<MentionItem[]>([]);
  const [composerReady, setComposerReady] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [caret, setCaret] = useState(0);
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
  const startupRecovery = useChatStartupRecovery({
    taskId, chatId, provider: 'antigravity',
    enabled: providerName === 'Antigravity' && draftHydrated && !readOnly && !externalSession,
    events, items: messageQueue, remove: removeQueuedMessage,
    draft: { input, resources: selectedResources, mentions: selectedMentions, collaborationTarget },
    apply: (draft) => {
      setInput(draft.input); setCaret(draft.input.length);
      setSelectedResources(draft.resources); setSelectedMentions(draft.mentions);
      setCollaborationTarget(draft.collaborationTarget);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    },
    notify: (text) => { message.error(text); },
  });
  const [fullAccess, setFullAccess] = useState(true);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [highlightedMessageKey, setHighlightedMessageKey] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<ComposerChatTreeHandle>(null);
  const [treeActiveId, setTreeActiveId] = useState<string>();
  const receivedOrder = useRef(0);
  const historyLoaded = useRef(false);
  const generatedTitleReceived = useRef(false);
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
    collaborationModeRevision.current += 1;
    setSettings({});
    setMenuActivatedChatId(null);
  }, [chatId]);

  useEffect(() => {
    setFocusMessageId(getChatMessageId(window.location.href));
    setHighlightedMessageKey(null);
  }, [chatId]);

  useEffect(() => {
    if (!highlightedMessageKey) return;
    const timer = window.setTimeout(() => setHighlightedMessageKey(null), 2_000);
    return () => window.clearTimeout(timer);
  }, [highlightedMessageKey]);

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
    if (externalSession) return;
    if (!cwdHydrated) return;
    let cancelled = false;
    const modeRevision = collaborationModeRevision.current;
    setComposerReady(false);
    setModels([]);
    setSettings((current): Record<string, string> => (
      current.collaborationMode ? { collaborationMode: current.collaborationMode } : {}
    ));
    setDefaultModel('');
    setDefaultModelProviderId(undefined);
    setDefaultEffort(undefined);
    setCurrentModel(undefined);
    setCurrentEffort(undefined);
    setModelRequest({ sequence: 0 });
    setModelSaving(false);
    modelSavingRef.current = false;
    void (async () => {
      try {
        const params = new URLSearchParams({ cwdRepo: cwdRepo ?? '', cwdPath });
        const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/composer?${params}`), { cache: 'no-store' });
        const json = await res.json();
        if (!json.ok) throw new Error(json.error || 'Composer 初始化失败');
        if (!cancelled) {
          setCommands((json.commands ?? []).filter((command: ComposerCommand) => presentation === 'main' || !['new', 'fork'].includes(command.name)));
          setModels(json.models ?? []);
          setSettings((current) => collaborationModeRevision.current === modeRevision
            ? json.settings ?? {}
            : { ...json.settings, collaborationMode: current.collaborationMode });
          if (providerName !== 'Antigravity' && typeof json.settings?.subagentFullAccess === 'boolean') setFullAccess(json.settings.subagentFullAccess);
          setDefaultModel(typeof json.defaultModel === 'string' ? json.defaultModel : '');
          setDefaultModelProviderId(typeof json.defaultModelProviderId === 'string' ? json.defaultModelProviderId : undefined);
          setDefaultEffort(typeof json.defaultEffort === 'string' ? json.defaultEffort : undefined);
          setCurrentModel(typeof json.currentModel === 'string' ? json.currentModel : undefined);
          setCurrentEffort(typeof json.currentEffort === 'string' ? json.currentEffort : undefined);
          if (typeof json.settings?.cwdPath === 'string') setCwdPath(json.settings.cwdPath);
          setSessionInitialized(json.sessionInitialized === true);
          setComposerError(null);
        }
      } catch (err) {
        // Old agents keep the basic codex exec composer available.
        if (!cancelled) setComposerError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setComposerReady(true);
      }
    })();
    return () => { cancelled = true; };
  }, [presentation, chatId, cwdHydrated, cwdPath, cwdRepo, externalSession, readOnly, setCwdPath, providerName, providerName === 'Antigravity' ? sessionId : null]);

  const trigger = useMemo(() => composerTrigger(input, caret, true), [input, caret]);
  const mentionTrigger = trigger?.type === 'mention' ? trigger.marker : undefined;
  const mentionQuery = trigger?.type === 'mention' ? trigger.query : null;
  useEffect(() => {
    if (readOnly) return;
    if (!composerReady || mentionQuery == null || mentionTrigger !== '$' && (activeCategory === 'chat' || activeCategory === 'user' || activeCategory === 'devbox')) {
      setMentionItems([]);
      setMentionLoading(false);
      return;
    }
    const controller = new AbortController();
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const params = new URLSearchParams({
            q: mentionQuery,
            cwdRepo: cwdRepo ?? '',
            cwdPath,
            taskId: chatListTaskId,
            kinds: mentionTrigger === '$' ? 'skill' : activeCategory,
          });
          const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/mentions?${params}`), { signal: controller.signal, cache: 'no-store' });
          const json = await res.json();
          if (!controller.signal.aborted) setMentionItems(json.ok ? json.items ?? [] : []);
        } catch {
          // A newer keystroke aborts stale mention searches.
        } finally {
          if (!controller.signal.aborted) setMentionLoading(false);
        }
      })();
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeCategory, chatId, chatListTaskId, composerReady, cwdPath, cwdRepo, mentionQuery, mentionTrigger, readOnly]);

  const slashMatch = trigger?.type === 'slash' ? ['/', trigger.query] : null;
  const visibleCommands = slashMatch
    ? commands.filter((command) => fuzzyMatch(command.name, slashMatch[1]))
    : [];
  const visibleModels = trigger?.type === 'model'
    ? models.filter((model) => {
        const query = trigger.query;
        return !query || `${model.displayName ?? ''} ${model.model ?? model.id ?? ''} ${model.modelProviderId ?? ''}`.toLocaleLowerCase().includes(query);
      })
    : [];
  const composerOptions = useMemo<ComposerOption[]>(() => {
    if (mentionQuery != null) {
      // Skill relevance order comes from the shared mentions API; group sorting is stable.
      return mentionItems
        .filter((item) => (item.enabled !== false || item.kind === 'agent') && item.kind === (mentionTrigger === '$' ? 'skill' : activeCategory))
        .sort(compareComposerMentionGroups)
        .map((mention) => ({ key: `mention:${mention.id}`, type: 'mention' as const, mention }));
    }
    if (trigger?.type === 'model') {
      if (providerName === 'TraeX') {
        return traexModelOptions(visibleModels).map(option => ({
          type: 'model', key: `model:${option.value}`, modelId: option.model, modelProviderId: option.modelProviderId,
          label: option.label, defaultEffort: option.defaultEffort,
        }));
      }
      return visibleModels.map((model) => {
        const modelId = String(model.model ?? model.id ?? '');
        return { key: `model:${modelId}`, type: 'model' as const, modelId,
          label: model.displayName || modelId, defaultEffort: model.defaultReasoningEffort };
      }).filter((option) => option.modelId);
    }
    return visibleCommands.map((command) => ({ key: `command:${command.name}`, type: 'command' as const, command }));
  }, [activeCategory, trigger, mentionItems, mentionQuery, mentionTrigger, providerName, visibleCommands, visibleModels]);
  const treeVisible = mentionTrigger === '@'
    && (activeCategory === 'chat' || activeCategory === 'user' || (devboxAvailable && activeCategory === 'devbox'));
  const ReferenceTree = activeCategory === 'user' ? ComposerUserTree : ComposerChatTree;
  const menuTriggered = Boolean(trigger);
  const menuVisible = draftHydrated && menuActivatedChatId === chatId && menuTriggered && !menuDismissed;

  useEffect(() => {
    setActiveOption(0);
  }, [activeCategory, input, composerOptions.length]);

  useEffect(() => {
    if (mentionQuery != null && !mentionWasOpen.current) setActiveCategory('skill');
    mentionWasOpen.current = mentionQuery != null;
  }, [mentionQuery]);

  useEffect(() => {
    const active = menuRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeOption}"]`);
    active?.scrollIntoView({ block: 'nearest' });
  }, [activeCategory, activeOption]);

  // Parent polling may update the initial run state while this panel is open;
  // a terminal transition also reconciles the native history snapshot.
  useEffect(() => {
    const finishedSinceLastSync = previousInitialRunning.current && !initialRunning;
    previousInitialRunning.current = initialRunning;
    setRunning(initialRunning);
    setStale(initialRunState === 'stale');
    if (!initialRunning) setStopping(false);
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

  // History belongs to the selected chat, not its transient run state. In
  // particular, idle -> running -> idle polling updates must not blank the
  // conversation and fetch the complete history again.
  useEffect(() => {
    let cancelled = false;
    const previewRequest = historyPreview ? new AbortController() : null;
    const initialLoad = !historyLoaded.current;
    const reconcileFloor = historyReconcileFloor.current;
    const modeRevision = collaborationModeRevision.current;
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
    void (async () => {
      try {
        const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/history${historyPreview ? '?completionWatermark=1' : ''}`), {
          cache: 'no-store', signal: previewRequest?.signal,
        });
        const json = await res.json();
        if (!res.ok || !json.ok) throw new Error(json.error || '历史加载失败');
        if (historyPreview && chatHistoryPreviewUnavailable(json, previewSessionId)) throw new Error('暂时无法读取会话历史');
        if (externalSession && !cancelled) setExternalHistoryError(null);
        if (!cancelled) {
          setSearchHistoryState(json.historySource === 'callbacks' && json.events?.length ? 'partial' : 'ready');
          setReadableChatId(chatId);
          setCollaborationPrompt(typeof json.collaborationPrompt === 'string' ? json.collaborationPrompt : null);
          const mode = json.collaborationMode;
          if ((mode === 'default' || mode === 'plan') && collaborationModeRevision.current === modeRevision) {
            collaborationModeRevision.current += 1;
            setSettings((current) => ({ ...current, collaborationMode: mode }));
          }
          const raw = (json.events ?? []) as Array<{ id?: number; action_id?: string; type: string; payload: unknown; created_at?: string }>;
          const history = raw.map((row) => ({
            callbackId: row.id,
            actionId: row.action_id,
            createdAt: row.created_at,
            receivedOrder: receivedOrder.current++,
            stage: row.type,
            payload: (row.payload ?? {}) as RawChatEvent['payload'],
          }));
          const historyMessages = reduceAppServerEvents(history, providerName);
          if (historyPreview) {
            setPreviewHistoryError(null);
            setPreviewThroughId(chatHistoryPreviewThroughId(json, historyMessages, history, provider));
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
  }, [chatId, externalSession, historyPreview, historyRefreshVersion, message, previewSessionId, provider, providerName, reconcileHistory]);

  const { recovery: chatStreamRecovery } = usePageEventSource(
    hasLiveStream && historyCheckpoint?.chatId === chatId
      ? withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/stream?after=${historyCheckpoint.cursor}`)
      : null,
    (messageEvent) => {
      try {
        const raw = JSON.parse(messageEvent.data) as {
          callbackId?: number;
          actionId?: string;
          createdAt?: string;
          stage: string;
          payload: RawChatEvent['payload'];
        };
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
        if (
          raw.stage === 'collaboration-mode-changed'
          && (raw.payload.mode === 'default' || raw.payload.mode === 'plan')
        ) {
          collaborationModeRevision.current += 1;
          setSettings((current) => ({ ...current, collaborationMode: raw.payload.mode as string }));
        }
        const event: RawChatEvent = { ...raw, receivedOrder: receivedOrder.current++ };
        if (providerName === 'Antigravity') startupRecovery.observe(event);
        setEvents((current) => mergeEvents(current, [event]));
        if (event.stage === 'started') {
          setRunning(true);
          setStale(false);
          onRunningChange?.(chatId, true);
          setPendingUser((current) => acknowledgePendingUser(current, event.actionId, event.payload));
        } else if (event.stage === 'chat-done' || event.stage === 'chat-failed') {
          setRunning(false);
          setStale(false);
          setStopping(false);
          onRunningChange?.(chatId, false);
          if (event.stage === 'chat-failed') {
            setPendingUser((current) => failPendingUser(current, event.actionId));
          }
          // Preserve the submitted prompt until the provider's native history
          // confirms it, even when a terminal SSE beats history persistence.
          historyRefreshPending.current = false;
          historyReconcileFloor.current = receivedOrder.current;
          setHistoryRefreshVersion((version) => version + 1);
        }
      } catch {
        // EventSource comments and malformed events are ignored.
      }
    },
    reconcileHistory,
  );

  const messages = useMemo(() => reduceAppServerEvents(events, providerName), [events, providerName]);
  const compactionActive = compactRequested
    || messages.some((item) => item.kind === 'compaction' && item.status === 'running');
  useEffect(() => {
    if (!running) setCompactRequested(false);
  }, [running]);
  const latestAssistantMessageKey = useMemo(
    () => [...messages].reverse().find((item) => item.kind === 'assistant')?.key,
    [messages],
  );
  const subagents = useMemo(
    () => providerName === 'TraeX' ? selectTraexSubagents(messages, running) : selectCodexSubagents(messages, running),
    [messages, providerName, running],
  );
  const subagentThreadIds = useMemo(
    () => new Set(subagents.flatMap((subagent) => subagent.threadId ? [subagent.threadId] : [])),
    [subagents],
  );
  const workingDirectoryLocked = fixedWorkingDirectory || sessionInitialized || messages.length > 0 || pendingUser.length > 0;
  const workingDirectoryReady = cwdHydrated && (workingDirectoryLocked || directoryReadyChatId === chatId);
  const awaitingUser = messages.some((item) => item.kind === 'ask-user' && item.status === 'pending');

  const interaction = useChatInteraction(chatId,
    !readOnly && historyCheckpoint?.chatId === chatId && running && !awaitingUser);
  useEffect(() => {
    const body = interaction.snapshot;
    if (!body?.ok || !body.active || !body.pending || readOnly || !running || awaitingUser) return;
    const pending = body.pending;
    setEvents((current) => mergeEvents(current, [{
      actionId: `interaction-state:${pending.requestId}`,
      receivedOrder: receivedOrder.current++,
      stage: 'interaction-request',
      payload: { interaction: pending },
    }]));
  }, [awaitingUser, interaction.snapshot, readOnly, running]);
  const timelineMessages = useMemo(() => mergeAgentDispatchMessages<ChatMessage>(messages, agentDispatchGroups, (group) => ({
    key: `agent-dispatch:${group.messageId}`, kind: 'user', text: group.prompt, actionId: group.messageId, occurredAt: group.occurredAt, resources: group.resources, actor: group.actor,
  })), [messages, agentDispatchGroups]);
  const getTraexHistoryBaseline = useCallback(() => {
    if (providerName !== 'TraeX' || !sessionId || historyCheckpoint?.chatId !== chatId) return undefined;
    const actionId = `native-traex:${sessionId}`;
    const existingKeys = new Set(messages.filter((item) => item.kind === 'user' && item.native && item.actionId === actionId).map((item) => item.key));
    return existingKeys.size ? { actionId, existingKeys } : undefined;
  }, [chatId, historyCheckpoint, messages, providerName, sessionId]);
  const queueFeedback = useMemo(() => projectChatQueueFeedback(messageQueue, pendingQueue, timelineMessages), [messageQueue, pendingQueue, timelineMessages]);
  useEffect(() => { forgetPending(queueFeedback.confirmedIds, queueFeedback.matchedHistoryKeys); }, [forgetPending, queueFeedback.confirmedIds, queueFeedback.matchedHistoryKeys]);
  useEffect(() => {
    if (!queueFeedback.completedSubmissionId) return;
    setHistoryRefreshVersion((version) => version + 1);
    void refreshAgentDispatches();
  }, [queueFeedback.completedSubmissionId, refreshAgentDispatches]);
  const collaborationQuery = collaborationPrompt && !messages.some((item) => item.kind === 'user')
    ? collaborationPrompt
    : null;
  const visibleTimelineMessages = useMemo(() => timelineMessages.filter((item) => item.kind !== 'thread-status'
    && !(item.kind === 'queue-status' && item.elapsedSeconds < 0)
    && (!item.threadId || !subagentThreadIds.has(item.threadId))), [timelineMessages, subagentThreadIds]);
  const waitingInProviderQueue = visibleTimelineMessages.some((item) => item.kind === 'queue-status');
  const listItems = useMemo<AppServerListItem[]>(() => groupChatOperations<ChatMessage>([
    ...(collaborationQuery ? [{
      key: 'collaboration:initial-query',
      type: 'message' as const,
      message: { key: 'collaboration:initial-query', kind: 'user' as const, text: collaborationQuery, observer: true },
    }] : []),
    ...visibleTimelineMessages.map((item) => ({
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
    ...(running && !stale && !awaitingUser && !waitingInProviderQueue ? [{ key: 'status:running', type: 'running' as const }] : []),
  ]), [awaitingUser, collaborationQuery, currentActor, pendingUser, queueFeedback.timelinePending, running, stale, visibleTimelineMessages, waitingInProviderQueue]);
  const { expandedOperationKeys, toggleOperationGroup } = useChatOperationExpansion(chatId);
  const focusedListKey = useMemo(() => {
    if (!focusMessageId) return null;
    return listItems.find((item) => item.type === 'message'
      && item.message.kind === 'assistant'
      && (item.message.messageId ?? item.message.key) === focusMessageId)?.key ?? null;
  }, [focusMessageId, listItems]);
  const historyEntries = useMemo(() => buildChatHistoryEntries(listItems, running), [listItems, running]);
  const getListItemKey = useCallback((item: AppServerListItem) => item.key, []);
  const consumeMessageFocus = useCallback(() => {
    if (!focusedListKey) return;
    setHighlightedMessageKey(focusedListKey);
    setFocusMessageId(null);
    window.history.replaceState(window.history.state, '', removeChatMessageId(window.location.href));
  }, [focusedListKey]);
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
  const replaceTrigger = useCallback((value: string) => {
    if (!trigger) return;
    const next = replaceComposerTrigger(input, trigger, value);
    setInput(next.text);
    setCaret(next.caret);
    setMenuDismissed(true);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current?.nativeElement as HTMLTextAreaElement | undefined;
      textarea?.focus();
      textarea?.setSelectionRange(next.caret, next.caret);
    });
  }, [input, trigger, setInput]);

  const selectMention = useCallback((item: MentionItem) => {
    if (item.enabled === false) return;
    if (item.kind === 'agent' && item.agentConfigId) {
      const token = agentMentionToken(item);
      replaceTrigger(`${token} `);
      setSelectedMentions((current) => [...current.filter((mention) => mention.token !== token), {
        kind: 'agent', agentConfigId: item.agentConfigId, agentScope: item.agentScope,
        teamId: item.teamId, label: item.label, token,
      }]);
      setMentionItems([]);
      setMenuDismissed(true);
      return;
    }
    if (item.kind === 'chat' && item.chatId === chatId) { message.info(SELF_CHAT_REFERENCE_ERROR); return; }
    if (item.kind === 'chat' && item.chatId) {
      const token = `@chat:${item.chatId}`;
      replaceTrigger(`${token} `);
      setSelectedMentions((current) => [
        ...current.filter((mention) => mention.token !== token),
        { kind: 'chat', chatId: item.chatId, label: item.label, token },
      ]);
      setMentionItems([]);
      setMenuDismissed(true);
      return;
    }
    if (item.kind === 'user' && item.userId) {
      const token = `@user:${item.userId}`;
      replaceTrigger(`${token} `);
      setSelectedMentions((current) => [
        ...current.filter((mention) => mention.token !== token),
        { kind: 'user', userId: item.userId, label: item.label, token },
      ]);
      void userReferences.prepare(item.userId);
      setMentionItems([]);
      setMenuDismissed(true);
      return;
    }
    if (item.kind !== 'skill' || !item.name) return;
    const token = `${mentionTrigger === '$' ? '$' : '@'}${item.name}`;
    replaceTrigger(`${token} `);
    setSelectedMentions((current) => [
      ...current.filter((mention) => mention.token !== token),
      { kind: 'skill', name: item.name, token },
    ]);
    setMentionItems([]);
  }, [chatId, mentionTrigger, message, replaceTrigger, setSelectedMentions, userReferences.prepare]);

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

  const runCommand = useCallback(async (
    name: string,
    args?: Record<string, unknown>,
    options?: { preserveInput?: boolean },
  ) => {
    if (name === 'skills') {
      setInput('@');
      return;
    }
    if (name === 'model' && !args) {
      setModelRequest((current) => ({ sequence: current.sequence + 1 }));
      setMenuDismissed(true);
      return;
    }
    if (!options?.preserveInput) setInput('');
    try {
      const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/command`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: name, args, cwdRepo, cwdPath }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || `/${name} 执行失败`);
      if (name === 'model' || name === 'plan') {
        if (activeComposerIdentity.current !== composerIdentity) return;
        if (name === 'plan') collaborationModeRevision.current += 1;
        setSettings((current) => name === 'plan'
          ? { ...current, collaborationMode: json.settings?.collaborationMode ?? 'default' }
          : { ...current, model: json.settings?.model, modelProviderId: json.settings?.modelProviderId, effort: json.settings?.effort });
        message.success(name === 'plan'
          ? `已切换到${json.settings?.collaborationMode === 'plan' ? '计划' : '默认'}模式`
          : `模型已切换为 ${json.settings?.model ?? ''}`);
      } else if (name === 'goal') {
        const goal = json.result?.goal ?? json.result;
        message.info(typeof goal?.objective === 'string' ? `目标：${goal.objective}` : args?.objective === 'clear' ? '目标已清除' : '当前没有目标');
      } else if (name === 'new' && json.chatId) {
        onChatCreated?.(json.chatId);
      } else if (name === 'compact' || name === 'review') {
        setRunning(true);
        if (name === 'compact') setCompactRequested(true);
        message.success(name === 'compact' ? '已开始压缩上下文' : '已开始审查未提交变更');
      } else if (name === 'stop') {
        message.success('已请求停止当前 turn');
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [chatId, composerIdentity, cwdPath, cwdRepo, message, onChatCreated]);

  const collaborationMode: AppServerCollaborationMode = settings.collaborationMode === 'plan' ? 'plan' : 'default';
  const selectCollaborationMode = useCallback((nextMode: AppServerCollaborationMode) => {
    if (nextMode !== collaborationMode) void runCommand('plan', { mode: nextMode }, { preserveInput: true });
  }, [collaborationMode, runCommand]);

  const dispatchMessage = useCallback(async (draft: QueuedChatMessage): Promise<'sent' | 'deferred' | 'failed'> => {
    const mentions = pruneChatMentions(draft.text, draft.mentions)
      .filter((mention) => mention.kind === 'chat' || draft.text.includes(mention.token));
    const resourceIds = draft.resources.map((resource) => resource.resourceId);
    const draftKey = JSON.stringify({ text: draft.text, cwdRepo: draft.cwdRepo, cwdPath: draft.cwdPath, mentions, resourceIds, collaborationTarget: draft.collaborationTarget });
    const requestId = retryDraft.current?.key === draftKey ? retryDraft.current.requestId : crypto.randomUUID();
    if (providerName === 'Antigravity') startupRecovery.remember(requestId, {
      input: draft.text, resources: draft.resources, mentions: draft.mentions, collaborationTarget: draft.collaborationTarget,
    });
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
        body: JSON.stringify({ chatId, text: draft.text, cwdRepo: draft.cwdRepo, cwdPath: draft.cwdPath, mentions, resourceIds, collaborationTarget: draft.collaborationTarget, requestId, fullAccess: draft.fullAccess }),
      });
      const json = await res.json();
      if (!json.ok) {
        const error = chatSendError(json) || `发送失败 (status ${json.status ?? '?'})`;
        if (isActiveTurnConflict(error)) {
          retryDraft.current = null;
          if (providerName === 'Antigravity') startupRecovery.forget(requestId);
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
        if (providerName === 'Antigravity') startupRecovery.forget(requestId);
        setPendingUser((current) => removePendingUser(current, requestId));
        setEvents((current) => current.filter((event) => !(event.actionId === requestId && event.payload.localSubmission === true)));
        void refreshAgentDispatches();
        return CHAT_QUEUE_DISPATCH_SENT;
      }
      if (json.collaborative && typeof json.chatId === 'string') onChatCreated?.(json.chatId);
      else if (typeof json.title === 'string' && !generatedTitleReceived.current) onTitleChange?.(chatId, json.title);
      retryDraft.current = null;
      setSessionInitialized(true);
      return CHAT_QUEUE_DISPATCH_SENT;
    } catch (err) {
      if (providerName === 'Antigravity') startupRecovery.forget(requestId);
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
  }, [chatId, currentActor, message, messages, onChatCreated, onRunningChange, onTitleChange, refreshAgentDispatches, providerName, startupRecovery.remember, startupRecovery.forget]);

  const steering = useChatSteering({
    chatId, running,
    interactionSnapshot: interaction.snapshot,
    refreshInteraction: interaction.refresh,
    allowSlashPrompts: providerName === 'Codex',
    blocked: readOnly || stale || awaitingUser || !composerReady || !workingDirectoryReady || resourceUpload.uploading,
    draft: { text: input, resources: selectedResources, mentions: selectedMentions, collaborationTarget },
    events,
    onAccepted: (receipt) => setEvents((current) => acceptUserMessage(current, receipt, receivedOrder.current++)),
    clearDraft: () => { setInput(''); setSelectedResources([]); setSelectedMentions([]); },
    normalSend: async () => { await send(); },
    queueLength: messageQueue.length,
    refreshQueue: refreshMessageQueue,
    notify: (text) => { message.info(text); },
  });

  const capacityRetryDisabled = readOnly || running || stale || awaitingUser || steering.busy
    || !composerReady || !workingDirectoryReady || modelSaving || messageQueue.length >= CHAT_MESSAGE_QUEUE_LIMIT;
  const capacityRetry = useChatCapacityRetry({
    disabled: capacityRetryDisabled,
    cwdRepo, cwdPath, fullAccess,
    enqueue: enqueueMessage,
    onError: (error) => { message.error(error); },
  });

  const submitOnce = useChatSubmitGuard(chatId);
  const send = useCallback(async () => {
    if (!workingDirectoryReady) {
      message.info('请等待工作目录加载完成，加载失败时请重试');
      return;
    }
    if (steering.busy) { message.info('这条插入消息仍在确认，请勿重复发送'); return; }
    if (collaborationTarget) { message.warning('旧版跨用户协同已停用，请移除后重新 @ 用户'); return; }
    if (hasUserReferences && selectedMentions.some((mention) => mention.kind === 'user' && !mention.referenceId)) { message.info('正在创建用户会话引用，请稍后发送'); return; }
    if (!running && userReferences.blocked) { message.info('用户会话资料仍在准备，请在准备完成后发送；失败时可重试或移除引用'); return; }
    if (modelSavingRef.current) {
      message.info('模型设置正在保存，请稍后发送');
      return;
    }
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
    if (text.startsWith('/')) {
      const [rawCommand] = text.slice(1).split(/\s+/, 1);
      if (rawCommand === 'model') {
        if (providerName !== 'Pi') await submitOnce(() => runCommand('model'));
        return;
      }
      if (rawCommand !== 'goal') {
        if (commands.some((command) => command.name === rawCommand)) {
          await submitOnce(() => runCommand(rawCommand));
          return;
        }
        // Unknown slash-prefixed text is still a valid prompt.
      }
    }
    const draft: QueuedChatMessage = {
      id: crypto.randomUUID(),
      text,
      resources: selectedResources,
      mentions: selectedMentions,
      collaborationTarget,
      cwdRepo,
      cwdPath,
      fullAccess,
    };
    const disposition = chatDraftDisposition({
      collaboration: Boolean(collaborationTarget),
      sessionInitialized: providerName === 'Antigravity' ? Boolean(sessionId) : sessionInitialized,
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
          await enqueueMessage(draft, !running && messageQueue.length === 0, getTraexHistoryBaseline());
        } catch (error) {
          message.error(error instanceof Error ? error.message : String(error));
          return;
        }
        userReferences.retain();
        clearMatchingDraft({ input, resources: selectedResources, mentions: selectedMentions, collaborationTarget });
        queueDispatchBlocked.current = false;
        return;
      }
      userReferences.retain();
      setInput('');
      setSelectedMentions([]);
      setSelectedResources([]);
      setCollaborationTarget(null);
      queueDispatchBlocked.current = false;
      const sent = await dispatchMessage(draft);
      if (sent === CHAT_QUEUE_DISPATCH_DEFERRED) {
        if (draft.collaborationTarget) {
          message.warning('协同发起需要等待当前对话完成');
          setInput(text);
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
          setSelectedMentions(draft.mentions);
          setSelectedResources(draft.resources);
          setCollaborationTarget(draft.collaborationTarget);
        }
      } else if (sent === CHAT_QUEUE_DISPATCH_FAILED) {
        setInput(text);
        setSelectedMentions(draft.mentions);
        setSelectedResources(draft.resources);
        setCollaborationTarget(draft.collaborationTarget);
      }
    });
  }, [submitOnce, presentation, chatId, steering.busy, hasUserReferences, userReferences, workingDirectoryReady, clearMatchingDraft, collaborationTarget, commands, composerReady, cwdPath, cwdRepo, dispatchMessage, enqueueMessage, fullAccess, getTraexHistoryBaseline, input, message, messageQueue.length, providerName, runCommand, running, selectedMentions, selectedResources, sessionInitialized, sessionId, setCollaborationTarget, setSelectedMentions, setSelectedResources]);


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
      if (!json.ok) throw new Error(json.error || '终止当前对话失败');
      if (json.reconciled || json.result?.interrupted === false) {
        setRunning(false);
        setStale(false);
        setStopping(false);
        onRunningChange?.(chatId, false);
      }
      const latestPendingUser = pendingUser[pendingUser.length - 1];
      const recovered = restoreDevboxTargetDraft(latestPendingUser?.text ?? latestUserMessage?.text ?? '',
        latestPendingUser?.mentions ?? latestUserMessage?.mentions);
      setInput(recovered.text);
      setCaret(recovered.text.length);
      setSelectedResources(latestPendingUser?.resources ?? latestUserMessage?.resources ?? []);
      setSelectedMentions(recovered.mentions);
      window.requestAnimationFrame(() => {
        const textarea = textareaRef.current?.nativeElement as HTMLTextAreaElement | undefined;
        if (!textarea) return;
        textarea.focus();
        textarea.setSelectionRange(recovered.text.length, recovered.text.length);
      });
      message.success('已请求终止当前对话');
    } catch (err) {
      setStopping(false);
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [chatId, cwdPath, cwdRepo, latestUserMessage, message, onRunningChange, pendingUser, running, setInput, setSelectedMentions, setSelectedResources, stopping]);

  const chooseOption = useCallback((option: ComposerOption) => {
    if (option.type === 'mention') {
      selectMention(option.mention);
    } else if (option.type === 'model') {
      replaceTrigger('');
      setModelRequest((current) => ({ sequence: current.sequence + 1, model: option.modelId, modelProviderId: option.modelProviderId }));
      setMenuDismissed(true);
    } else {
      if (option.command.name === 'goal') {
        replaceTrigger('/goal ');
        setMenuDismissed(true);
        window.requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      if (option.command.name === 'skills') {
        replaceTrigger('@');
        setMenuDismissed(false);
        return;
      }
      replaceTrigger('');
      void runCommand(option.command.name, undefined, { preserveInput: true });
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [runCommand, selectMention, replaceTrigger]);

  const handleComposerKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    const intent = resolveComposerSubmitIntent(event, composerExpanded);
    if (intent === 'compose') return;
    if (intent === 'ignore') { event.preventDefault(); return; }
    if (menuVisible && treeVisible && activeCategory !== 'chat' && treeRef.current?.handleKeyDown(event)) return;
    if (intent === 'steer' && ['Codex', 'TraeX'].includes(providerName)) { event.preventDefault(); void steering.submit(); return; }
    if (menuVisible) {
      if (mentionQuery != null && mentionTrigger !== '$' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault();
        setActiveCategory((current) => nextComposerCategory(current, event.key === 'ArrowRight' ? 1 : -1, devboxAvailable));
        return;
      }
      if (treeVisible && activeCategory === 'chat') {
        if (treeRef.current?.handleKeyDown(event)) return;
        if (event.key === 'Enter' && !event.shiftKey || event.key === 'Tab') { event.preventDefault(); return; }
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (composerOptions.length) {
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          setActiveOption((current) => (current + delta + composerOptions.length) % composerOptions.length);
        }
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        const option = composerOptions[activeOption];
        if (option) {
          event.preventDefault();
          chooseOption(option);
          return;
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuDismissed(true);
        return;
      }
    }
    if (handleHistoryKeyDown(event)) return;
    if (insertComposerIndent({ event, setInput, textareaRef, onCaretChange: setCaret })) return;
    if (intent === 'send' || (intent === 'steer' && (composerExpanded ? event.metaKey : !event.shiftKey))) {
      event.preventDefault();
      void send();
    }
  }, [steering.submit, providerName, activeOption, chooseOption, activeCategory, devboxAvailable, treeVisible, composerExpanded, composerOptions, handleHistoryKeyDown, mentionQuery, mentionTrigger, menuVisible, send, setInput]);

  const modelSelectorProps = {
    chatId, cwdPath, models, settings, defaultModel, defaultEffort, running,
    disabled: readOnly || !composerReady || Boolean(composerError) || Boolean(collaborationTarget),
    request: modelRequest,
    onSavingChange: (saving: boolean) => {
      if (activeComposerIdentity.current !== composerIdentity) return;
      modelSavingRef.current = saving;
      setModelSaving(saving);
    },
    onSaved: (selection: { model: string; effort: string; modelProviderId?: string }) => {
      if (activeComposerIdentity.current !== composerIdentity) return;
      setSettings((current) => ({ ...current, ...selection }));
      setInput((current) => /^\/model(?:\s|$)/.test(current) ? '' : current);
    },
  };
  const modelSelector = providerName === 'Antigravity'
    ? <AntigravityModelSelector key={composerIdentity} loading={!composerReady} {...modelSelectorProps} />
    : providerName === 'DeepSeek Harness'
    ? <DshModelSelector key={composerIdentity} {...modelSelectorProps} />
    : providerName === 'Codex'
    ? presentation === 'sidebar'
      ? <CodexModelEffortSelector key={composerIdentity} {...modelSelectorProps} currentModel={currentModel} currentEffort={currentEffort} />
      : <CodexApiModelSelector key={composerIdentity} {...modelSelectorProps} currentModel={currentModel} currentEffort={currentEffort} onChatCreated={onChatCreated} />
    : providerName === 'TraeX'
      ? <TraeXModelEffortSelector key={composerIdentity} {...modelSelectorProps} defaultModelProviderId={defaultModelProviderId} />
      : null;
  const displayedSelection = providerName === 'DeepSeek Harness' || providerName === 'Antigravity'
    ? { model: settings.model || defaultModel || '', effort: settings.effort, label: models.find(model => model.id === (settings.model || defaultModel))?.displayName || '默认模型' }
    : providerName === 'Codex'
    ? codexDisplaySelection(models, settings, { model: currentModel, effort: currentEffort })
    : providerName === 'TraeX'
      ? traexDisplaySelection(models, settings, { model: defaultModel, modelProviderId: defaultModelProviderId, effort: defaultEffort })
      : null;

  const renderMessage = (item: Extract<AppServerListItem, { type: 'message' }>) => (
    <ChatSearchTarget key={item.key} id={item.key}>
      <ConversationItem
        taskId={taskId}
        chatId={chatId}
        agentName={providerName}
        onChatSelect={onChatSelect}
        conversationHref={conversationHref}
        message={item.message}
        subagent={subagents.find((subagent) => subagent.key === `${providerName === 'TraeX' ? 'traex' : 'codex'}:${item.message.key}`)}
        isLatestAssistant={item.message.key === latestAssistantMessageKey}
        focused={item.message.key === highlightedMessageKey}
        s={s}
        pending={item.pending}
        readOnly={readOnly}
        onCapacityRetry={readOnly ? undefined : capacityRetry.retry}
        capacityRetryDisabled={capacityRetryDisabled}
        capacityRetryBusy={capacityRetry.busy}
        onInteractionAnswered={(requestId, answers) => {
          setEvents((current) => mergeEvents(current, [{
            actionId: `interaction-answer:${requestId}`,
            receivedOrder: receivedOrder.current++,
            stage: 'interaction-resolved',
            payload: { requestId, answers },
          }]));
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
      <div className="weacon-chat-header" style={{ padding: presentation === 'sidebar' ? `${space[2]}px ${space[3]}px` : `${space[3]}px ${space[4]}px`, borderBottom: `1px solid ${s.borderSecondary}`, display: 'flex', alignItems: 'center', gap: space[2] }}>
        {presentation === 'main' && taskPickerAction}
        <AgentProviderIcon provider={provider} size={12} className="weacon-chat-provider-icon" style={{ color: s.textTertiary }} />
        {presentation === 'sidebar' && <Text type="secondary">{providerName}</Text>}
        {presentation === 'main' && <div className="weacon-chat-identity" style={{ display: 'flex', alignItems: 'center', gap: space[1], flex: '1 1 160px', minWidth: 'min(112px, 30%)' }}>
          <Text className="weacon-chat-devbox" type="secondary" ellipsis style={{ maxWidth: '32%', flexShrink: 1 }} title={devboxName}>{devboxName}</Text>
          <Text className="weacon-chat-devbox" type="secondary">/</Text>
          <Text strong ellipsis style={{ minWidth: 0 }} title={taskName}>{taskName}</Text>
        </div>}
        {presentation === 'main' && <ShellResumeButton chatId={chatId} providerLabel={providerName} running={running} readOnly={readOnly} />}
        <ChatSessionId sessionId={sessionId} />
        {presentation === 'main' && <Text className="weacon-chat-provider-status" type="secondary" style={{ fontSize: typography.fontSize.xs }}>{providerName} · {externalSession ? '本地对话' : readOnly ? '历史只读' : '实时'}</Text>}
        {headerRightAction}
        {historyPreview && !previewHistoryError && <ChatHistoryPreviewRefresh loading={loading} onRefresh={retryHistory} />}
        {(readOnly || !modelSelector) && <div className="weacon-chat-model">
          {displayedSelection?.model ? (
            <Tooltip title={displayedSelection.label}>
              <BusinessTag type="neutral" compact>
                <span className="weacon-chat-model-label" style={{ display: 'block', maxWidth: 'min(220px, 30vw)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {displayedSelection.label}
                </span>
              </BusinessTag>
            </Tooltip>
          ) : !displayedSelection && (settings.model || defaultModel) ? (
            <BusinessTag type="neutral"><span className="weacon-chat-model-label" title={settings.model || defaultModel}>{settings.model || defaultModel}</span></BusinessTag>
          ) : null}
        </div>}
        {readOnly && !externalSession && <BusinessTag className="weacon-chat-mode">{APP_SERVER_COLLABORATION_MODE_META[collaborationMode].label}</BusinessTag>}
        {running && !stale && (
          <BusinessTag type={awaitingUser || waitingInProviderQueue ? 'warning' : 'running'}
            icon={awaitingUser ? undefined : waitingInProviderQueue ? <ClockCircleOutlined /> : <LoadingOutlined spin />} style={{ marginLeft: 'auto' }}>
            {awaitingUser ? '等待回答' : waitingInProviderQueue ? '排队中' : '运行中'}
          </BusinessTag>
        )}
        {stale && <BusinessTag type="warning" style={{ marginLeft: 'auto' }}>状态失联</BusinessTag>}
        {presentation === 'main' && sideChatAction}
      </div>

      {historyPreview && previewHistoryError && <ChatHistoryPreviewError error={previewHistoryError} loading={loading} onRetry={retryHistory} />}
      <VirtualChatList
        streamRecovery={externalSession ? externalStreamRecovery : chatStreamRecovery}
        items={listItems}
        getItemGap={chatOperationItemGap}
        historyEntries={historyEntries}
        searchItems={listItems}
        searchHistoryState={loading ? 'loading' : searchHistoryState}
        resetKey={chatId}
        getItemKey={getListItemKey}
        focusKey={focusedListKey}
        onFocusConsumed={consumeMessageFocus}
        renderItem={(item) => item.type === 'running' ? (
          <div style={{ display: 'flex', gap: space[2], color: s.textTertiary, alignItems: 'center', paddingLeft: space[1] }}>
            <AgentProviderIcon provider={provider} size={12} />
            <span className="weacon-status-dot" aria-hidden data-pulse="true" style={{ color: s.colorRunning }} />
            <span className="weacon-shimmer">{providerName} 正在处理…</span>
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
        estimateSize={(item) => item.type === 'operations' ? 20 : item.type === 'running' ? 28 : item.message.kind === 'ask-user' ? 180 : item.message.kind === 'activity' ? 96 : 88}
        emptyState={loading ? (
          <div style={{ textAlign: 'center', padding: space[6] }}><Spin /></div>
        ) : previewHistoryError ? null : (
          <Empty description={<Text type="secondary">{historyPreview ? '暂无对话内容' : `开始和 ${providerName} 对话吧`}</Text>} style={{ paddingTop: space[8] }} />
        )}
        footer={(
          <>
          <ChatSteeringReceipts chatId={chatId} items={steering.receipts} />
          {!compactionActive && <ChatContextIndicator
            events={events}
            onCompact={readOnly ? undefined : () => void runCommand('compact')}
            busy={running}
          />}
          </>
        )}
      />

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
            onInject={['Codex', 'TraeX'].includes(providerName) && running && !stale ? (id) => { const item = messageQueue.find((entry) => entry.id === id); if (item) void steering.submit(item); } : undefined}
            canInject={(id) => {
              const item = messageQueue.find((candidate) => candidate.id === id);
              return Boolean(item && item.status === 'queued' && !item.blocked && !item.collaborationTarget && !item.mentions.some((mention) => mention.kind === 'user' || mention.kind === 'agent' || mention.kind === 'devbox') && !steering.uncertainQueueIds.includes(id));
            }}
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
                  setSelectedMentions(item.mentions);
                  setSelectedResources(item.resources);
                  setCollaborationTarget(item.collaborationTarget);
                  setFullAccess(item.fullAccess);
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
                  ref={menuRef}
                  mode={mode}
                  role={treeVisible ? undefined : 'listbox'}
                  aria-label={mentionQuery != null ? (mentionTrigger === '$' ? '引用 Skill' : '引用候选') : `${providerName} 命令`}
                  tabs={mentionQuery != null && mentionTrigger !== '$' && (
                    <ComposerCategoryTabs value={activeCategory} onChange={setActiveCategory} mode={mode} devboxAvailable={devboxAvailable} />
                  )}
                >
              {treeVisible ? (
                activeCategory === 'devbox'
                  ? <ComposerDevboxTree ref={treeRef} onActiveChange={setTreeActiveId} chatId={chatId} query={mentionQuery ?? ''} onSelect={selectDevboxTarget} />
                  : <ReferenceTree key={chatId} ref={treeRef} onActiveChange={setTreeActiveId} chatId={chatId} query={mentionQuery ?? ''} onSelect={selectMention} />
              ) : null}
              {!treeVisible && composerOptions.map((option, index) => {
                const selected = index === activeOption;
                const group = option.type === 'mention' ? composerMentionGroup(option.mention) : null;
                const previous = composerOptions[index - 1];
                const previousGroup = previous?.type === 'mention' ? composerMentionGroup(previous.mention) : null;
                return (
                  <div key={option.key}>
                    {group && group !== previousGroup ? (
                      <div style={{ padding: `${index === 0 ? space[1] : space[2]}px ${space[3]}px ${space[1]}px`, color: s.textTertiary, fontSize: typography.fontSize.xs, fontWeight: 600 }}>
                        {group}
                      </div>
                    ) : null}
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      aria-disabled={option.type === 'mention' && option.mention.enabled === false}
                      data-option-index={index}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActiveOption(index)}
                      onClick={() => chooseOption(option)}
                      style={{ width: '100%', border: 0, background: selected ? s.controlSelectedBg : 'transparent', color: s.textPrimary, padding: `${space[2]}px ${space[3]}px`, textAlign: 'left', cursor: 'pointer', borderRadius: radius.sm }}
                    >
                      {option.type === 'command' && <><Text strong>/<ComposerMatchText value={option.command.name} query={slashMatch?.[1] ?? ''} /></Text><Text type="secondary" style={{ marginLeft: space[2], fontSize: typography.fontSize.xs }}><ComposerMatchText value={option.command.description} query={slashMatch?.[1] ?? ''} /></Text></>}
                      {option.type === 'mention' && (option.mention.kind === 'skill'
                        ? <ComposerSkillOption skill={option.mention} query={mentionQuery ?? ''} />
                        : <><BusinessTag>{option.mention.kind === 'agent' ? 'Agent' : '会话'}</BusinessTag><Text strong style={{ marginLeft: space[2] }}><ComposerMatchText value={option.mention.label} query={mentionQuery ?? ''} /></Text>{(option.mention.email || option.mention.detail || option.mention.description) && <Text type="secondary" ellipsis style={{ display: 'block', marginTop: space[1], fontSize: typography.fontSize.xs }}><ComposerMatchText value={option.mention.detail || option.mention.description || option.mention.email} query={mentionQuery ?? ''} /></Text>}</>)}
                      {option.type === 'model' && <><Text strong>{option.label}</Text><Text type="secondary" style={{ marginLeft: space[2], fontSize: typography.fontSize.xs }}>{option.defaultEffort || 'default'}</Text></>}
                    </button>
                  </div>
                );
              })}
              {!treeVisible && composerOptions.length === 0 && (
                <div style={{ padding: `${space[3]}px ${space[4]}px`, color: s.textSecondary, textAlign: 'center' }}>
                  {mentionQuery != null && mentionLoading ? <><Spin size="small" /> <span style={{ marginLeft: space[2] }}>正在搜索 {activeCategory}…</span></> : composerError && mentionQuery != null ? `当前 DevBox 暂不可用：${composerError}` : '没有匹配项'}
                </div>
              )}
              <div style={{ padding: `${space[1]}px ${space[3]}px`, color: s.textTertiary, fontSize: typography.fontSize.xs, borderTop: `1px solid ${s.borderSecondary}` }}>
                {treeVisible && activeCategory !== 'chat' ? '↑↓ 浏览 · Enter/Tab 选择 · Shift+Enter 展开 · ←→ 切换分类 · Esc 关闭' : treeVisible ? '↑↓ 浏览 · Enter/Tab 展开或引用 · ←→ 切换分类 · Esc 关闭' : <>{mentionQuery != null && mentionTrigger !== '$' ? '←→ 切换分类 · ' : ''}↑↓ 选择 · Enter/Tab 确认 · Esc 关闭</>}
              </div>
                </ComposerSuggestionsPopover>
              )}
              <ChatComposerInput key={chatId} mentions={selectedMentions}
                onRestoreMentions={(restored) => setSelectedMentions((current) => [...current, ...restored.filter((item) => !current.some((entry) => entry.token === item.token))] as ComposerMention[])}
                expanded={composerExpanded} onExpandedChange={setComposerExpanded}
                ref={textareaRef} value={input}
                onChange={(event: ChangeEvent<HTMLTextAreaElement>) => {
                  setInput(event.target.value);
                  setCaret(event.target.selectionStart);
                  setMenuActivatedChatId(chatId);
                  setMenuDismissed(false);
                }}
                onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
                aria-controls={menuVisible && treeVisible ? `composer-${activeCategory}-tree-${chatId}` : undefined}
                aria-activedescendant={menuVisible && treeVisible ? treeActiveId : undefined}
                onPointerDown={cancelHistoryOnPointerDown} onPaste={handleComposerPaste} onKeyDown={handleComposerKeyDown}
                placeholder="输入消息；$ 调用 Skill，@ 引用，/ 执行命令"
                aria-expanded={menuVisible} aria-haspopup={treeVisible ? "tree" : "listbox"} />
            </div>
            <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: space[2], padding: `0 ${space[2]}px ${space[2]}px` }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                {collaborationTarget && (
                  <div style={{ marginBottom: space[1] }}>
                    <CollaborationUserTag target={collaborationTarget} onRemove={() => setCollaborationTarget(null)} disabled={running} />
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
              {!running && providerName !== 'Antigravity' && (
                // 仅隐藏模式和授权控件，保留现有设置、命令与发送行为。
                <div hidden>
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      selectedKeys: [collaborationMode],
                      items: APP_SERVER_COLLABORATION_MODES.map((mode) => ({
                        key: mode,
                        label: APP_SERVER_COLLABORATION_MODE_META[mode].label,
                        title: APP_SERVER_COLLABORATION_MODE_META[mode].description,
                      })),
                      onClick: ({ key }) => selectCollaborationMode(key as AppServerCollaborationMode),
                    }}
                  >
                    <Tooltip placement="right" title={APP_SERVER_COLLABORATION_MODE_META[collaborationMode].description}>
                      <button
                        type="button"
                        aria-label={`选择 ${providerName} 模式`}
                        style={{
                          marginBottom: space[2],
                          border: `1px solid ${APP_SERVER_COLLABORATION_MODE_META[collaborationMode].border}`,
                          borderRadius: radius.sm,
                          padding: `2px ${space[2]}px`,
                          color: APP_SERVER_COLLABORATION_MODE_META[collaborationMode].color,
                          background: APP_SERVER_COLLABORATION_MODE_META[collaborationMode].background,
                          fontSize: typography.fontSize.xs,
                          lineHeight: '18px',
                          cursor: 'pointer',
                        }}
                      >
                        {APP_SERVER_COLLABORATION_MODE_META[collaborationMode].label}
                      </button>
                    </Tooltip>
                  </Dropdown>
                  <Tooltip title={providerName === 'Pi'
                    ? fullAccess ? '全部授权已开启：Pi 可以读写文件并执行 Shell 命令' : '全部授权已关闭：Pi 仅可使用只读工具'
                    : fullAccess ? `全部授权已开启：${providerName} 将跳过审批与沙箱限制` : `全部授权已关闭：${providerName} 使用按需审批与工作区沙箱`}>
                    <Space size={space[1]} style={{ marginBottom: space[2] }}>
                      <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>全部授权</Text>
                      <Switch size="small" checked={fullAccess} onChange={setFullAccess} aria-label={`${providerName} 全部授权`} />
                    </Space>
                  </Tooltip>
                </div>
              )}
              {modelSelector && <div className="weacon-chat-model weacon-chat-composer-model">{modelSelector}</div>}
              {running ? (
                <ChatRunningActionButton
                  hasContent={Boolean(input.trim()) || selectedResources.length > 0}
                  queueDisabled={!workingDirectoryReady || resourceUpload.uploading || modelSaving}
                  steerDisabled={['Pi', 'DeepSeek Harness', 'Antigravity'].includes(providerName) || hasAgentReferences || hasUserReferences || hasDevboxTarget || !workingDirectoryReady || resourceUpload.uploading}
                  steering={steering.busy}
                  stopping={stopping}
                  steerHint={hasDevboxTarget ? 'DevBox 目标请使用普通发送或加入队列' : hasAgentReferences ? 'Agent 引用请使用正常发送或加入队列' : hasUserReferences ? '用户会话引用请使用正常发送或加入队列' : ['Pi', 'DeepSeek Harness', 'Antigravity'].includes(providerName) ? `${providerName} 暂不支持运行中引导` : steering.capability?.reason || '引导当前对话'}
                  queueHint={createsDevboxChat ? '将新建 Chat 请求加入队列' : undefined}
                  onQueue={() => void send()}
                  onSteer={() => void steering.submit()}
                  onStop={() => void stop()}
                />
              ) : (
                <ChatSendButton
                  onSend={() => void send()}
                  disabled={steering.busy || !workingDirectoryReady || resourceUpload.uploading || (!input.trim() && selectedResources.length === 0) || modelSaving}
                  expanded={composerExpanded}
                  hint={createsDevboxChat ? '新建 Chat' : undefined}
                />
              )}
            </div>
          </ChatComposerFrame>
        </div>
      </div> : (
        <div style={{ padding: space[3], borderTop: `1px solid ${s.borderSecondary}`, textAlign: 'center' }}>
          {externalSession ? externalHistoryError && <Text type="secondary">本地会话同步暂不可用：{externalHistoryError}</Text>
            : <Text type="secondary">{liveReadOnly ? '协同发起 · 正在实时追踪对方 Devbox 会话' : '旁观模式 · 仅可查看历史记录'}</Text>}
          {externalSession && !desktopOnly && ['Codex', 'TraeX', 'DeepSeek Harness', 'Antigravity'].includes(providerName) && <LocalChatComposer key={chatId} chatId={chatId}
            hideUntilSupported={providerName === 'DeepSeek Harness' || providerName === 'Antigravity'}
            onAccepted={() => setHistoryRefreshVersion((value) => value + 1)} />}
        </div>
      )}
    </div>
  );
}

function ConversationItem({ taskId, chatId, agentName, onChatSelect, conversationHref, message, subagent, isLatestAssistant, focused, s, pending, readOnly, onCapacityRetry, capacityRetryDisabled, capacityRetryBusy, onInteractionAnswered }: {
  taskId: string;
  chatId: string;
  agentName: NonNullable<AppServerChatPanelProps['providerName']>;
  onChatSelect?: (chatId: string) => void;
  conversationHref?: string;
  message: ChatMessage;
  subagent?: AppServerSubagent;
  isLatestAssistant?: boolean;
  focused?: boolean;
  s: ReturnType<typeof getSemantic>;
  pending?: boolean;
  readOnly?: boolean;
  onCapacityRetry?: () => Promise<void>;
  capacityRetryDisabled?: boolean;
  capacityRetryBusy?: boolean;
  onInteractionAnswered?: (requestId: string, answers: AskUserAnswers) => void;
}) {
  const provider = APP_SERVER_PROVIDER[agentName];
  if (message.kind === 'queue-status') {
    if (message.elapsedSeconds < 0) return null;
    const minutes = Math.floor(message.elapsedSeconds / 60);
    const detail = [
      message.position != null ? `当前排在第 ${message.position} 位` : null,
      minutes > 0 ? `已等待 ${minutes} 分钟` : '刚刚进入队列',
      message.message,
    ].filter(Boolean).join(' · ');
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: space[2], color: s.textTertiary }}>
        <ClockCircleOutlined aria-hidden />
        <Text type="secondary" style={{ fontSize: typography.fontSize.sm, overflowWrap: 'anywhere' }}>
          {agentName} 正在排队 · {detail}
        </Text>
      </div>
    );
  }
  if (message.kind === 'compaction') {
    const failed = message.status === 'error';
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: space[2], color: s.textTertiary }}>
        <span style={{ height: 1, flex: 1, background: s.borderSecondary }} />
        {message.status === 'running'
          ? <LoadingOutlined spin />
          : failed
            ? <ExclamationCircleOutlined style={{ color: s.colorError }} />
            : <CheckCircleOutlined />}
        <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>
          {message.status === 'running'
            ? '正在压缩上下文…'
            : failed
              ? '上下文压缩已停止'
              : '上下文已压缩'}
        </Text>
        <span style={{ height: 1, flex: 1, background: s.borderSecondary }} />
      </div>
    );
  }
  if (message.kind === 'image') {
    const isUser = message.role === 'user';
    return (
      <div style={{ display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start', gap: space[2], alignItems: 'flex-start' }}>
        {!isUser && <AgentProviderIcon provider={provider} size={12} style={{ color: s.textTertiary }} />}
        <TimestampedBubble collapseTone={isUser ? 'user' : 'default'} occurredAt={message.occurredAt} s={s} style={{ maxWidth: '88%' }}>
          <div style={{ padding: isUser ? space[2] : 0, borderRadius: radius.lg, background: isUser ? s.bgUserBubble : 'transparent' }}>
            {isUser && <ChatMessageOrigin origin={message.origin} />}
            <ChatInlineImageGallery images={message.images} />
          </div>
        </TimestampedBubble>
        {isUser && <ChatMessageAvatar actor={message.actor} />}
      </div>
    );
  }
  if (message.kind === 'ask-user') {
    return (
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: space[2] }}>
        <AgentProviderIcon provider={provider} size={12} style={{ color: s.textTertiary }} />
        <TimestampedBubble collapsible={false} occurredAt={message.occurredAt} s={s} style={{ width: '85%', maxWidth: 720 }}>
          {message.interaction.kind === 'approval' ? <DshApprovalCard chatId={chatId} interaction={message.interaction} status={message.status} readOnly={readOnly} onAnswered={onInteractionAnswered} /> : <AskUserQuestionCard
            taskId={taskId}
            chatId={chatId}
            agentName={agentName}
            interaction={message.interaction}
            status={message.status}
            answers={message.answers}
            readOnly={readOnly}
            onAnswered={onInteractionAnswered}
          />}
        </TimestampedBubble>
      </div>
    );
  }
  if (message.kind === 'user') {
    const result = parseSubagentResult(message.text);
    if (result) return <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
      <TimestampedBubble occurredAt={message.occurredAt} s={s} style={{ maxWidth: '88%' }}>
        <ChatSubagentResultCard result={result} onOpenSubagent={onChatSelect} s={s} />
      </TimestampedBubble>
    </div>;
    const chatPrompt = parseChatSessionPrompt(message.text);
    const userPromptReferences = [...chatPrompt.userReferences, ...(message.mentions ?? []).filter((mention) => mention.kind === 'user' && mention.userId && !chatPrompt.userReferences.some((reference) => reference.userId === mention.userId)).map((mention) => ({ userId: mention.userId!, name: mention.label || mention.userId!, referenceId: mention.referenceId || '', path: '' }))];
    chatPrompt.text = userSessionDisplayText(chatPrompt.text, userPromptReferences);
    const feishuRequest = parseFeishuCurrentRequest(chatPrompt.text);
    const observerPrompt = feishuRequest === null ? parseObserverPrompt(chatPrompt.text) : null;
    const isObserverQuery = feishuRequest === null && (message.observer === true || observerPrompt !== null);
    const promptText = feishuRequest ?? observerPrompt?.question ?? chatPrompt.text;
    const promptMentions = chatPrompt.devboxTarget ? [...(message.mentions ?? []), ...chatPrompt.devboxTarget.mentions] : message.mentions ?? [];
    const createsDevboxChat = chatPrompt.devboxTarget ? chatPrompt.devboxTarget.mode === 'create' : undefined;
    return (
      <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start', gap: space[2] }}>
        <TimestampedBubble
          actions={promptText.trim() ? <ChatMessageActions kind="prompt" text={chatMentionDisplayText(promptText, promptMentions, createsDevboxChat)} /> : undefined}
          collapseTone="user"
          occurredAt={message.occurredAt}
          pending={pending}
          s={s}
          style={{ maxWidth: '80%' }}
        >
          <div style={{ background: s.bgUserBubble, color: s.textPrimary, padding: `${space[2]}px ${space[3]}px`, borderRadius: radius.lg, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            <ChatMessageOrigin origin={message.origin} />
            <ChatResourceGallery chatId={chatId} resources={message.resources} />
            <ChatInlineImageGallery images={message.images} />
            <Space size={space[1]} align="start" style={{ maxWidth: '100%' }} styles={{ item: { minWidth: 0 } }}>
              <span style={{ display: 'flex', minWidth: 0, flexDirection: 'column', alignItems: 'flex-start', gap: space[1] }}>
                <ChatUserSessionPromptTags references={userPromptReferences} />
                <ChatSessionPromptTags references={chatPrompt.references} />
                {isObserverQuery && (
                  <Tooltip
                    placement="topLeft"
                    styles={{ container: { maxWidth: 680 } }}
                    title={(
                      <div style={{ maxHeight: 420, overflow: 'auto', padding: space[1], whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: typography.fontSize.xs, lineHeight: 1.6 }}>
                        {observerPrompt?.context || '完整的三方观察上下文正在从目标 DevBox 同步。'}
                      </div>
                    )}
                  >
                    <button
                      type="button"
                      aria-label="查看三方观察上下文"
                      style={{
                        display: 'inline-flex', alignItems: 'center', gap: space[1], padding: `2px ${space[2]}px`,
                        border: '1px solid color-mix(in srgb, currentColor 18%, transparent)', borderRadius: 'var(--bx-radius-full)',
                        background: 'color-mix(in srgb, currentColor 6%, transparent)',
                        color: 'inherit', cursor: 'help', font: 'inherit', fontSize: typography.fontSize.xs, lineHeight: 1.5,
                      }}
                    >
                      <GlobalOutlined />
                      <span>三方观察 · 只读上下文</span>
                    </button>
                  </Tooltip>
                )}
                <span data-chat-search-text><ChatAgentMentionText text={promptText} mentions={promptMentions} createsDevboxChat={createsDevboxChat} /></span>
              </span>
            </Space>
          </div>
        </TimestampedBubble>
        {feishuRequest !== null && <ChatPromptOriginal text={message.text} />}
        <ChatMessageAvatar actor={message.actor} />
      </div>
    );
  }
  if (message.kind === 'activity') {
    if (message.category === 'subagent' && subagent) {
      return (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: space[2] }}>
          <AgentProviderIcon provider={provider} size={12} style={{ color: s.colorPrimary }} />
          <TimestampedBubble occurredAt={message.occurredAt} s={s} style={{ width: '85%' }}>
            <AppServerSubagentDisclosure subagent={subagent} s={s} chatId={chatId} />
          </TimestampedBubble>
        </div>
      );
    }
    const imageParams = message.resourcePath
      ? new URLSearchParams(message.resourcePath.startsWith('/')
        ? { chatId, absolutePath: message.resourcePath, format: 'image' }
        : { chatId, path: message.resourcePath, format: 'binary' })
      : undefined;
    const imageUrl = imageParams
      ? withBase(`/api/resources/preview?${imageParams}`)
      : undefined;
    const imageName = message.resourcePath?.split('/').at(-1) || 'Codex 查看图片';
    const icon = message.category === 'subagent'
      ? <BranchesOutlined />
      : message.category === 'skill'
        ? <ThunderboltOutlined />
        : message.category === 'file'
          ? <FileSyncOutlined />
          : message.category === 'web'
            ? <GlobalOutlined />
            : message.category === 'command'
              ? <CodeOutlined />
              : <ToolOutlined />;
    return (
      <TimestampedBubble
        occurredAt={message.occurredAt}
        timestampPlacement="after"
        s={s}
        style={{ width: 'fit-content', maxWidth: '100%' }}
      >
        <ToolActivityLine title={message.title} summary={message.summary} detail={message.detail} status={message.status} icon={icon} s={s}>
            {imageUrl && message.status === 'success' && (
              <div style={{ marginTop: message.detail ? space[2] : 0 }}>
                <Image
                  src={imageUrl}
                  alt={imageName}
                  style={{
                    display: 'block',
                    maxWidth: 480,
                    maxHeight: 360,
                    objectFit: 'contain',
                    borderRadius: radius.sm,
                    background: s.bgHover,
                  }}
                />
              </div>
            )}
        </ToolActivityLine>
      </TimestampedBubble>
    );
  }
  if (message.kind === 'error') {
    return (
      <ChatModelCapacityError provider={provider} text={message.text} detail={message.detail} occurredAt={message.occurredAt} s={s} onRetry={onCapacityRetry} disabled={capacityRetryDisabled} busy={capacityRetryBusy} />
    );
  }
  if (message.kind === 'interrupted' || message.kind === 'diagnostic' || message.kind === 'warning') {
    return <ChatTimelineNotice kind={message.kind} text={message.text} occurredAt={message.occurredAt} s={s} />;
  }
  if (message.kind === 'thread-status') return null;
  if (message.kind === 'assistant') {
    const getReplyLink = () => {
      const href = conversationHref ? new URL(conversationHref, window.location.href).href : window.location.href;
      return buildChatMessageLink(href, message.messageId ?? message.key);
    };
    return (
      <div className={chatMarkdownStyles.assistantReply} style={{ display: 'flex', gap: space[2], alignItems: 'flex-start' }}>
        <AgentProviderIcon provider={provider} size={12} style={{ color: s.textTertiary }} />
        <TimestampedBubble
          actions={<ChatMessageActions kind="reply" text={message.text} getReplyLink={getReplyLink} />}
          collapsible={!isLatestAssistant}
          highlighted={focused}
          occurredAt={message.occurredAt}
          s={s}
          style={{ maxWidth: '88%' }}
        >
          <div style={{ padding: `0 ${space[1]}px ${space[2]}px`, wordBreak: 'break-word' }}>
            <ChatMarkdown content={message.text} semantic={s} chatId={chatId} />
          </div>
        </TimestampedBubble>
      </div>
    );
  }
  return null;
}
