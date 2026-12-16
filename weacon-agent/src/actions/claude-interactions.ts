import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 4;
const MAX_TEXT = 2_000;
const MAX_INTERACTION_ALIASES = 256;

export interface ClaudeQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface ClaudeQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: ClaudeQuestionOption[];
}

export interface ClaudePendingInteraction {
  type: 'ask-user-question';
  requestId: string;
  toolUseId: string;
  taskId: string;
  chatId: string;
  sessionId: string;
  questions: ClaudeQuestion[];
  createdAt: string;
  fingerprint?: string;
  aliases?: ClaudeInteractionAlias[];
}

export interface ClaudeInteractionAlias {
  requestId: string;
  toolUseId: string;
}

export type ClaudeInteractionCoalesceResult = 'duplicate' | 'conflict' | 'overflow';

interface ClaudeStreamContent {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  tool_use_id?: unknown;
  is_error?: unknown;
  content?: unknown;
}

interface ClaudeStreamEvent {
  type?: unknown;
  subtype?: unknown;
  task_id?: unknown;
  status?: unknown;
  patch?: unknown;
  tasks?: unknown;
  task_type?: unknown;
  description?: unknown;
  message?: { content?: unknown };
}

export interface ClaudeBackgroundTask {
  taskId: string;
  taskType?: string;
  description?: string;
}

export interface ClaudeAskUserFailure {
  toolUseId: string;
  error: string;
}

export interface ClaudeBackgroundTaskState {
  activeTaskIds: Set<string>;
  tasks: Map<string, ClaudeBackgroundTask>;
  snapshotSeen: boolean;
}

const TERMINAL_BACKGROUND_TASK_STATUSES = new Set([
  'cancelled',
  'completed',
  'failed',
  'killed',
  'stopped',
  'terminated',
]);

function streamTaskId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function boundedTaskText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function backgroundTask(value: unknown): ClaudeBackgroundTask | null {
  const raw = value && typeof value === 'object' ? value as ClaudeStreamEvent : {};
  const taskId = streamTaskId(raw.task_id);
  if (!taskId) return null;
  const taskType = boundedTaskText(raw.task_type, 64);
  const description = boundedTaskText(raw.description, 300);
  return {
    taskId,
    ...(taskType ? { taskType } : {}),
    ...(description ? { description } : {}),
  };
}

export function listClaudeBackgroundTasks(state: ClaudeBackgroundTaskState): ClaudeBackgroundTask[] {
  return [...state.activeTaskIds]
    .map((taskId) => state.tasks.get(taskId) ?? { taskId })
    .sort((left, right) => left.taskId.localeCompare(right.taskId));
}

/**
 * Keep the stdin lifecycle aligned with Claude print mode's native background
 * task drain. `background_tasks_changed` is the authoritative snapshot. Until
 * the first snapshot arrives, individual lifecycle events cover older clients;
 * afterwards they must not override the snapshot because their relative order
 * is unspecified by Claude's stream protocol.
 */
export function updateClaudeBackgroundTaskIds(event: unknown, state: ClaudeBackgroundTaskState): void {
  const stream = event && typeof event === 'object' ? event as ClaudeStreamEvent : {};
  if (stream.type !== 'system') return;
  if (stream.subtype === 'background_tasks_changed' && Array.isArray(stream.tasks)) {
    const previousTasks = state.tasks;
    const nextTasks = new Map<string, ClaudeBackgroundTask>();
    state.snapshotSeen = true;
    state.activeTaskIds.clear();
    for (const raw of stream.tasks) {
      const task = backgroundTask(raw);
      if (!task) continue;
      state.activeTaskIds.add(task.taskId);
      nextTasks.set(task.taskId, {
        ...(nextTasks.get(task.taskId) ?? previousTasks.get(task.taskId)),
        ...task,
        taskId: task.taskId,
      });
    }
    state.tasks = nextTasks;
    return;
  }
  if (state.snapshotSeen) return;
  const taskId = streamTaskId(stream.task_id);
  if (!taskId) return;
  if (stream.subtype === 'task_started') {
    state.activeTaskIds.add(taskId);
    const task = backgroundTask(stream);
    if (task) state.tasks.set(taskId, task);
    return;
  }
  const patch = stream.patch && typeof stream.patch === 'object'
    ? stream.patch as { status?: unknown }
    : {};
  const rawStatus = stream.subtype === 'task_updated' ? patch.status : stream.status;
  const status = typeof rawStatus === 'string'
    ? rawStatus.trim().toLowerCase()
    : '';
  if (
    (stream.subtype === 'task_updated' || stream.subtype === 'task_notification')
    && TERMINAL_BACKGROUND_TASK_STATUSES.has(status)
  ) {
    state.activeTaskIds.delete(taskId);
    state.tasks.delete(taskId);
  }
}

/** A result is terminal only after native background work and user input settle. */
export function shouldCloseClaudeInput(
  event: unknown,
  activeBackgroundTaskIds: ReadonlySet<string>,
  hasPendingInteraction: boolean,
): boolean {
  const stream = event && typeof event === 'object' ? event as ClaudeStreamEvent : {};
  return stream.type === 'result' && activeBackgroundTaskIds.size === 0 && !hasPendingInteraction;
}

/** A successful result means the visible response is ready, even if process cleanup is still pending. */
export function shouldMarkClaudeResponseReady(
  event: unknown,
  hasPendingInteraction: boolean,
  responseReady: boolean,
): boolean {
  const stream = event && typeof event === 'object' ? event as ClaudeStreamEvent : {};
  return stream.type === 'result'
    && stream.subtype === 'success'
    && !hasPendingInteraction
    && !responseReady;
}

/** Claude can consume schema validation tool results and retry the call itself. */
export function isRecoverableAskUserInputFailure(failure: ClaudeAskUserFailure): boolean {
  return /(?:^|>)InputValidationError:/i.test(failure.error)
    || /AskUserQuestion failed due to the following issue:\s*The required parameter\b/i.test(failure.error);
}

/** Track AskUserQuestion tool ids even when Claude's control_request is lost. */
export function claudeAskUserToolUseIds(event: unknown): string[] {
  const stream = event && typeof event === 'object' ? event as ClaudeStreamEvent : {};
  if (stream.type !== 'assistant' || !Array.isArray(stream.message?.content)) return [];
  return stream.message.content.flatMap((raw) => {
    const content = raw && typeof raw === 'object' ? raw as ClaudeStreamContent : {};
    const id = typeof content.id === 'string' ? content.id.trim() : '';
    return content.type === 'tool_use' && content.name === 'AskUserQuestion' && id ? [id] : [];
  });
}

/**
 * Detect a failed AskUserQuestion result. Claude persists tool results as a
 * user-role event, so this must key on the tracked tool id rather than role.
 */
export function claudeAskUserFailure(
  event: unknown,
  trackedToolUseIds: ReadonlySet<string>,
): ClaudeAskUserFailure | null {
  const stream = event && typeof event === 'object' ? event as ClaudeStreamEvent : {};
  if (stream.type !== 'user' || !Array.isArray(stream.message?.content)) return null;
  for (const raw of stream.message.content) {
    const content = raw && typeof raw === 'object' ? raw as ClaudeStreamContent : {};
    const toolUseId = typeof content.tool_use_id === 'string' ? content.tool_use_id.trim() : '';
    if (content.type !== 'tool_result' || content.is_error !== true || !trackedToolUseIds.has(toolUseId)) continue;
    const detail = extractToolResultText(content.content);
    return {
      toolUseId,
      error: detail || 'AskUserQuestion failed before the user could answer',
    };
  }
  return null;
}

function extractToolResultText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return [];
    const block = raw as { text?: unknown; content?: unknown };
    const text = typeof block.text === 'string'
      ? block.text
      : typeof block.content === 'string'
        ? block.content
        : '';
    return text.trim() ? [text.trim()] : [];
  }).join('\n');
}

function boundedString(value: unknown, field: string, required = true): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (required && !text) throw new Error(`AskUserQuestion: missing ${field}`);
  if (text.length > MAX_TEXT) throw new Error(`AskUserQuestion: ${field} is too long`);
  return text;
}

export function parseAskUserQuestions(input: Record<string, unknown>): ClaudeQuestion[] {
  if (!Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > MAX_QUESTIONS) {
    throw new Error(`AskUserQuestion: questions must contain 1-${MAX_QUESTIONS} items`);
  }
  return input.questions.map((raw, questionIndex) => {
    if (!raw || typeof raw !== 'object') throw new Error(`AskUserQuestion: invalid question ${questionIndex + 1}`);
    const question = raw as Record<string, unknown>;
    if (!Array.isArray(question.options) || question.options.length < 2 || question.options.length > MAX_OPTIONS) {
      throw new Error(`AskUserQuestion: question ${questionIndex + 1} must contain 2-${MAX_OPTIONS} options`);
    }
    return {
      question: boundedString(question.question, `questions[${questionIndex}].question`),
      header: boundedString(question.header, `questions[${questionIndex}].header`),
      multiSelect: question.multiSelect === true,
      options: question.options.map((rawOption, optionIndex) => {
        if (!rawOption || typeof rawOption !== 'object') {
          throw new Error(`AskUserQuestion: invalid option ${questionIndex + 1}.${optionIndex + 1}`);
        }
        const option = rawOption as Record<string, unknown>;
        const preview = boundedString(option.preview, `questions[${questionIndex}].options[${optionIndex}].preview`, false);
        return {
          label: boundedString(option.label, `questions[${questionIndex}].options[${optionIndex}].label`),
          description: boundedString(option.description, `questions[${questionIndex}].options[${optionIndex}].description`),
          ...(preview ? { preview } : {}),
        };
      }),
    };
  });
}

/** Stable semantic identity; transport request/tool ids deliberately do not participate. */
export function askUserQuestionFingerprint(questions: ClaudeQuestion[]): string {
  return createHash('sha256').update(JSON.stringify(questions)).digest('hex');
}

/**
 * Keep one user-visible interaction per turn while retaining every native control
 * request that must receive the eventual answer.
 */
export function coalesceClaudePendingInteraction(
  current: ClaudePendingInteraction,
  incoming: ClaudePendingInteraction,
): ClaudeInteractionCoalesceResult {
  const currentFingerprint = current.fingerprint ?? askUserQuestionFingerprint(current.questions);
  const incomingFingerprint = incoming.fingerprint ?? askUserQuestionFingerprint(incoming.questions);
  current.fingerprint = currentFingerprint;
  if (currentFingerprint !== incomingFingerprint) return 'conflict';
  const known = new Set([
    `${current.requestId}\0${current.toolUseId}`,
    ...(current.aliases ?? []).map((alias) => `${alias.requestId}\0${alias.toolUseId}`),
  ]);
  const key = `${incoming.requestId}\0${incoming.toolUseId}`;
  if (!known.has(key)) {
    if ((current.aliases?.length ?? 0) >= MAX_INTERACTION_ALIASES) return 'overflow';
    current.aliases = [...(current.aliases ?? []), {
      requestId: incoming.requestId,
      toolUseId: incoming.toolUseId,
    }];
  }
  return 'duplicate';
}

export function validateAskUserAnswers(
  questions: ClaudeQuestion[],
  value: unknown,
): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('AskUserQuestion: answers must be an object');
  }
  const rawAnswers = value as Record<string, unknown>;
  const answers: Record<string, string> = {};
  for (const question of questions) {
    const answer = boundedString(rawAnswers[question.question], `answer for "${question.question}"`);
    answers[question.question] = answer;
  }
  return answers;
}

export function askUserControlResponse(
  interaction: ClaudePendingInteraction,
  answers: Record<string, string>,
): Record<string, unknown> {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: interaction.requestId,
      response: {
        behavior: 'allow',
        updatedInput: { questions: interaction.questions, answers },
        toolUseID: interaction.toolUseId,
      },
    },
  };
}

export function askUserControlResponses(
  interaction: ClaudePendingInteraction,
  answers: Record<string, string>,
): Record<string, unknown>[] {
  return [
    askUserControlResponse(interaction, answers),
    ...(interaction.aliases ?? []).map((alias) => askUserControlResponse({
      ...interaction,
      requestId: alias.requestId,
      toolUseId: alias.toolUseId,
      aliases: undefined,
    }, answers)),
  ];
}

/**
 * Resolve Claude permission requests that do not have a Platform interaction UI.
 * ExitPlanMode is the protocol-level completion of a plan turn, so allow it;
 * every other tool fails closed instead of leaving Claude blocked on stdin.
 */
export function unattendedToolControlResponse(
  requestId: string,
  toolName: string,
  toolUseId: string,
  input: unknown,
): Record<string, unknown> {
  if (toolName === 'ExitPlanMode') {
    return {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: {
          behavior: 'allow',
          updatedInput: input,
          toolUseID: toolUseId,
        },
      },
    };
  }
  return {
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: requestId,
      error: `Unsupported interactive Claude tool permission request: ${toolName || 'unknown'}`,
    },
  };
}

export function interactionFile(taskRoot: string, chatId: string): string {
  return path.join(taskRoot, 'sessions', 'claude', 'interactions', `${chatId}.json`);
}

export function persistPendingInteraction(taskRoot: string, interaction: ClaudePendingInteraction): void {
  const file = interactionFile(taskRoot, interaction.chatId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(interaction)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function readPendingInteraction(taskRoot: string, chatId: string): ClaudePendingInteraction | null {
  const file = interactionFile(taskRoot, chatId);
  if (!fs.existsSync(file)) return null;
  try {
    const interaction = JSON.parse(fs.readFileSync(file, 'utf8')) as ClaudePendingInteraction;
    return interaction?.type === 'ask-user-question' && interaction.chatId === chatId ? interaction : null;
  } catch {
    return null;
  }
}

export function clearPendingInteraction(taskRoot: string, chatId: string, requestId?: string): void {
  const file = interactionFile(taskRoot, chatId);
  if (!fs.existsSync(file)) return;
  if (requestId && readPendingInteraction(taskRoot, chatId)?.requestId !== requestId) return;
  fs.unlinkSync(file);
}
