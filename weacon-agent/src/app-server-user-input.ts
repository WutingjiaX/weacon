export type JsonObject = Record<string, unknown>;

export interface AppServerQuestion {
  id: string;
  answerKey: string;
  question: string;
  header: string;
  multiSelect: boolean;
  allowCustom?: boolean;
  isSecret?: boolean;
  options: Array<{ label: string; description: string }>;
}

export interface PendingAppServerUserInput {
  type: 'ask-user-question';
  requestId: string;
  toolUseId: string;
  threadId: string;
  questions: AppServerQuestion[];
  createdAt: string;
}

export interface PendingNativeUserInput extends PendingAppServerUserInput {
  rpcId: unknown;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function parseAppServerUserInput(rpcId: unknown, params: JsonObject): PendingNativeUserInput {
  const threadId = text(params.threadId);
  const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
  const questions = rawQuestions.map((raw, index) => {
    const question = raw && typeof raw === 'object' ? raw as JsonObject : {};
    const id = text(question.id) || `question-${index + 1}`;
    return {
      id,
      answerKey: id,
      question: text(question.question) || id,
      header: text(question.header) || `问题 ${index + 1}`,
      multiSelect: question.multiSelect === true,
      allowCustom: question.isOther === true || !Array.isArray(question.options) || question.options.length === 0,
      isSecret: question.isSecret === true,
      options: (Array.isArray(question.options) ? question.options : []).map((rawOption) => {
        const option = rawOption && typeof rawOption === 'object' ? rawOption as JsonObject : {};
        return { label: text(option.label), description: text(option.description) };
      }).filter((option) => option.label),
    };
  });
  if (!threadId || questions.length === 0) throw new Error('app-server requestUserInput is incomplete');
  const toolUseId = text(params.itemId) || `rpc-${String(rpcId)}`;
  return {
    type: 'ask-user-question',
    rpcId,
    requestId: `${threadId}:${toolUseId}`,
    toolUseId,
    threadId,
    questions,
    createdAt: new Date().toISOString(),
  };
}

export function nativeUserInputAnswers(
  pending: PendingNativeUserInput,
  rawAnswers: unknown,
): { answers: Record<string, { answers: string[] }> } {
  if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
    throw new Error('requestUserInput answers must be an object');
  }
  const values = rawAnswers as Record<string, unknown>;
  const answers: Record<string, { answers: string[] }> = {};
  for (const question of pending.questions) {
    const rawAnswer = values[question.id];
    const answer = Array.isArray(rawAnswer)
      ? rawAnswer.map(text).filter(Boolean)
      : [text(rawAnswer)].filter(Boolean);
    if (answer.length === 0) throw new Error(`missing answer for "${question.question}"`);
    answers[question.id] = { answers: answer };
  }
  return { answers };
}
