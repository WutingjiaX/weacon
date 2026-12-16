export const CUSTOM_ANSWER_SUFFIX = '_custom';
export const ANSWER_FIELDS_MAP_FIELD = '__weacon_answer_fields';

export type CardInteractionAnswers = Record<string, string | string[]>;

export interface AnswerInteractionField {
  answerKey: string;
  required: boolean;
}

export function parsePromptInteractionInput(
  raw: Record<string, unknown> | undefined,
): CardInteractionAnswers | null {
  if (!raw || Object.keys(raw).some((key) => key !== 'prompt')) return null;
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
  if (!prompt || prompt.length > 1000) return null;
  return { prompt };
}

export function parseAnswerInteractionInput(
  raw: Record<string, unknown> | undefined,
  answerKeys: unknown,
): CardInteractionAnswers | null {
  if (!raw) return null;
  if (!Array.isArray(answerKeys) || !answerKeys.every((key) => typeof key === 'string' && key)) return null;
  return parseQuestionInteractionInput(raw, answerKeys.map((answerKey) => ({ answerKey, required: true })));
}

export function parseAnswerInteractionFields(value: unknown, questionCount: number): AnswerInteractionField[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length !== questionCount) return null;
  const keys = new Set<string>();
  const fields: AnswerInteractionField[] = [];
  for (const field of value) {
    if (typeof field?.answerKey !== 'string' || !field.answerKey.trim() || typeof field.required !== 'boolean'
      || keys.has(field.answerKey)) return null;
    fields.push({ answerKey: field.answerKey, required: field.required });
    keys.add(field.answerKey);
  }
  return fields;
}

export function parseQuestionInteractionInput(
  form: Record<string, unknown> | undefined,
  fields: AnswerInteractionField[],
): CardInteractionAnswers | null {
  if (!fields.length || form !== undefined && (!form || typeof form !== 'object' || Array.isArray(form))) return null;
  const inputs = new Map<string, string | string[]>();
  for (const [name, value] of Object.entries(form ?? {})) {
    const match = /^q(0|[1-9]\d*)(?:_custom)?$/.exec(name);
    if (!match || Number(match[1]) >= fields.length) return null;
    if (typeof value === 'string') {
      const answer = value.trim();
      if (answer.length > 1000) return null;
      if (answer) inputs.set(name, answer);
    } else if (Array.isArray(value) && value.length <= 8
      && value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 300)) {
      if (value.length) inputs.set(name, value);
    } else {
      return null;
    }
  }
  const answers: Array<[string, string | string[]]> = [];
  for (const [index, field] of fields.entries()) {
    const name = `q${index}`;
    const answer = inputs.get(`${name}${CUSTOM_ANSWER_SUFFIX}`) ?? inputs.get(name);
    if (answer !== undefined) answers.push([field.answerKey, answer]);
    else if (field.required) return null;
  }
  return Object.fromEntries(answers);
}
