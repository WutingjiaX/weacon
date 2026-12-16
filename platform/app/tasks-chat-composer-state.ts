'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pruneChatMentions } from './lib/chatMentions.mjs';
import type { Dispatch, KeyboardEvent, PointerEvent, SetStateAction } from 'react';
import type { InputRef } from 'antd';
import type { ChatResource, CollaborationTarget } from './components/ChatResources';

export interface ComposerMention {
  kind: 'file' | 'skill' | 'agent' | 'chat' | 'user' | 'devbox';
  agentConfigId?: number;
  agentScope?: 'personal' | 'team';
  teamId?: number;
  path?: string;
  name?: string;
  chatId?: string;
  userId?: string;
  devboxId?: string;
  taskId?: string;
  referenceId?: string;
  label?: string;
  token: string;
}

export interface ComposerDraft {
  input: string;
  resources: ChatResource[];
  mentions: ComposerMention[];
  collaborationTarget: CollaborationTarget | null;
}

/** Save recovery before dismissing it; also works when the user switched Chats. */
export function restoreChatComposerDraft(taskId: string, chatId: string, recovered: ComposerDraft, current?: ComposerDraft): ComposerDraft {
  const key = draftStorageKey(taskId, chatId);
  const previous = current ?? readDraft(key);
  const draft = {
    input: previous.input && previous.input !== recovered.input ? `${previous.input}\n\n${recovered.input}` : recovered.input,
    resources: [...previous.resources, ...recovered.resources.filter((item) => !previous.resources.some((old) => old.resourceId === item.resourceId))],
    mentions: [...previous.mentions, ...recovered.mentions.filter((item) => !previous.mentions.some((old) => old.token === item.token))],
    collaborationTarget: previous.collaborationTarget ?? recovered.collaborationTarget,
  };
  try { window.localStorage.setItem(key, JSON.stringify(draft)); } catch { /* Keep the recovered draft usable in memory. */ }
  return draft;
}

const DRAFT_STORAGE_VERSION = 1;
// v2 changes cwdPath from repo-relative (for historical single-repo chats) to
// always being relative to the task worktree root. Do not reuse v1 values: a
// remembered "src" would otherwise move from worktree/repo/src to worktree/src.
const WORKING_DIRECTORY_STORAGE_VERSION = 2;

function draftStorageKey(taskId: string, chatId: string): string {
  return `weacon:chat-composer-draft:v${DRAFT_STORAGE_VERSION}:${encodeURIComponent(taskId)}:${encodeURIComponent(chatId)}`;
}

export function clearChatComposerDraft(taskId: string, chatId: string): void {
  try { window.localStorage.removeItem(draftStorageKey(taskId, chatId)); } catch { /* Storage may be unavailable. */ }
}

function workingDirectoryStorageKey(taskId: string): string {
  return `weacon:chat-working-directory:v${WORKING_DIRECTORY_STORAGE_VERSION}:${encodeURIComponent(taskId)}`;
}

function readWorkingDirectory(key: string): string {
  try {
    return window.localStorage.getItem(key)?.trim() || '.';
  } catch {
    return '.';
  }
}

export function useTaskWorkingDirectory(taskId: string): {
  cwdPath: string;
  setCwdPath: Dispatch<SetStateAction<string>>;
  rememberWorkingDirectory: (value: string) => void;
  hydrated: boolean;
} {
  const key = workingDirectoryStorageKey(taskId);
  const [cwdPath, setCwdPath] = useState('.');
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);

  useEffect(() => {
    setCwdPath(readWorkingDirectory(key));
    setHydratedKey(key);
  }, [key]);

  const rememberWorkingDirectory = useCallback((value: string) => {
    setCwdPath(value);
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Storage can be unavailable or full; selecting a directory must still work.
    }
  }, [key]);

  return { cwdPath, setCwdPath, rememberWorkingDirectory, hydrated: hydratedKey === key };
}

export function insertComposerIndent({
  event,
  setInput,
  textareaRef,
  onCaretChange,
}: {
  event: KeyboardEvent<HTMLTextAreaElement>;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: { current: InputRef | null };
  onCaretChange?: (caret: number) => void;
}): boolean {
  if (event.key !== 'Tab') return false;
  event.preventDefault();
  const start = event.currentTarget.selectionStart;
  const end = event.currentTarget.selectionEnd;
  const nextCaret = start + 2;
  setInput(`${event.currentTarget.value.slice(0, start)}  ${event.currentTarget.value.slice(end)}`);
  onCaretChange?.(nextCaret);
  window.requestAnimationFrame(() => {
    const textarea = textareaRef.current?.nativeElement as HTMLTextAreaElement | undefined;
    textarea?.focus();
    textarea?.setSelectionRange(nextCaret, nextCaret);
  });
  return true;
}

function readDraft(key: string): ComposerDraft {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? 'null') as Partial<ComposerDraft> | null;
    return {
      input: typeof value?.input === 'string' ? value.input : '',
      resources: Array.isArray(value?.resources) ? value.resources : [],
      mentions: Array.isArray(value?.mentions) ? value.mentions : [],
      collaborationTarget: value?.collaborationTarget && typeof value.collaborationTarget.userId === 'string'
        ? value.collaborationTarget
        : null,
    };
  } catch {
    return { input: '', resources: [], mentions: [], collaborationTarget: null };
  }
}

export function useChatComposerDraft(taskId: string, chatId: string): {
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  selectedResources: ChatResource[];
  setSelectedResources: Dispatch<SetStateAction<ChatResource[]>>;
  selectedMentions: ComposerMention[];
  setSelectedMentions: Dispatch<SetStateAction<ComposerMention[]>>;
  collaborationTarget: CollaborationTarget | null;
  setCollaborationTarget: Dispatch<SetStateAction<CollaborationTarget | null>>;
  clearMatchingDraft: (submitted: ComposerDraft) => boolean;
  legacyCollaborationDraft: boolean;
  hydrated: boolean;
} {
  const key = draftStorageKey(taskId, chatId);
  const [input, setInput] = useState('');
  const [selectedResources, setSelectedResources] = useState<ChatResource[]>([]);
  const [storedMentions, setSelectedMentions] = useState<ComposerMention[]>([]);
  const selectedMentions = useMemo(() => pruneChatMentions(input, storedMentions), [input, storedMentions]);
  const [legacyCollaborationDraft, setLegacyCollaborationDraft] = useState(false);
  const [collaborationTarget, setCollaborationTarget] = useState<CollaborationTarget | null>(null);
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);
  const latestDraft = useRef({ key, input, resources: selectedResources, mentions: selectedMentions, collaborationTarget });
  latestDraft.current = { key, input, resources: selectedResources, mentions: selectedMentions, collaborationTarget };

  const clearMatchingDraft = useCallback((submitted: ComposerDraft) => {
    const current = latestDraft.current;
    if (current.key !== key || current.input !== submitted.input || current.resources !== submitted.resources
      || current.mentions !== submitted.mentions || current.collaborationTarget !== submitted.collaborationTarget) return false;
    setInput('');
    setSelectedResources([]);
    setSelectedMentions([]);
    setCollaborationTarget(null);
    return true;
  }, [key]);

  useEffect(() => {
    const draft = readDraft(key);
    setInput(draft.input);
    setSelectedResources(draft.resources);
    setSelectedMentions(draft.mentions);
    setLegacyCollaborationDraft(Boolean(draft.collaborationTarget));
    setCollaborationTarget(null);
    setHydratedKey(key);
  }, [key]);

  useEffect(() => {
    if (hydratedKey === key && selectedMentions.length !== storedMentions.length) setSelectedMentions(selectedMentions);
  }, [hydratedKey, key, selectedMentions, storedMentions]);

  useEffect(() => {
    if (hydratedKey !== key) return;
    try {
      if (!input && selectedResources.length === 0 && selectedMentions.length === 0 && !collaborationTarget) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, JSON.stringify({ input, resources: selectedResources, mentions: selectedMentions, collaborationTarget }));
      }
    } catch {
      // Storage can be unavailable or full; composing must continue to work.
    }
  }, [collaborationTarget, hydratedKey, input, key, selectedMentions, selectedResources]);

  return {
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
    hydrated: hydratedKey === key,
  };
}

interface HistoryNavigation {
  index: number;
  expectedCaret: number;
}

export function useChatQueryHistory({
  queries,
  input,
  setInput,
  textareaRef,
  disabled,
  onRecall,
}: {
  queries: string[];
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: { current: InputRef | null };
  disabled?: boolean;
  onRecall?: (value: string, index: number) => void;
}): {
  handleHistoryKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  cancelHistoryOnPointerDown: (event: PointerEvent<HTMLTextAreaElement>) => void;
} {
  const navigation = useRef<HistoryNavigation | null>(null);

  const cancelHistory = useCallback(() => {
    navigation.current = null;
  }, []);

  const recall = useCallback((index: number) => {
    const value = index === queries.length ? '' : queries[index] ?? '';
    navigation.current = { index, expectedCaret: value.length };
    setInput(value);
    onRecall?.(value, index);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current?.nativeElement as HTMLTextAreaElement | undefined;
      textarea?.setSelectionRange(value.length, value.length);
    });
  }, [onRecall, queries, setInput, textareaRef]);

  const handleHistoryKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (event.nativeEvent.isComposing || disabled) return false;
    const current = navigation.current;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      if (current) cancelHistory();
      return false;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      if (current) cancelHistory();
      return false;
    }
    if (queries.length === 0) return false;
    if (!current) {
      if (input !== '' || event.key === 'ArrowDown') return false;
      event.preventDefault();
      recall(queries.length - 1);
      return true;
    }
    if (event.currentTarget.selectionStart !== current.expectedCaret || event.currentTarget.selectionEnd !== current.expectedCaret) {
      cancelHistory();
      return false;
    }
    const nextIndex = event.key === 'ArrowUp'
      ? Math.max(0, current.index - 1)
      : Math.min(queries.length, current.index + 1);
    event.preventDefault();
    recall(nextIndex);
    return true;
  }, [cancelHistory, disabled, input, queries.length, recall]);

  const cancelHistoryOnPointerDown = useCallback((_event: PointerEvent<HTMLTextAreaElement>) => {
    cancelHistory();
  }, [cancelHistory]);

  return { handleHistoryKeyDown, cancelHistoryOnPointerDown };
}
