'use client';

import { useEffect, useMemo, useState } from 'react';
import { App, Button, Checkbox, Input, Radio, Space, Typography } from 'antd';
import { QuestionCircleOutlined } from '@ant-design/icons';
import { withBase } from '../lib/basePath';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { BusinessTag } from './BusinessTag';

const { Text } = Typography;

export interface AskUserQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface AskUserQuestion {
  detail?: string;
  answerKey?: string;
  question: string;
  header: string;
  multiSelect: boolean;
  allowCustom?: boolean;
  required?: boolean;
  isSecret?: boolean;
  options: AskUserQuestionOption[];
}

export type AskUserAnswer = string | string[];
export type AskUserAnswers = Record<string, AskUserAnswer>;

export interface AskUserInteraction {
  kind?: 'question' | 'approval';
  toolName?: string;
  reason?: string;
  type: 'ask-user-question';
  requestId: string;
  toolUseId: string;
  questions: AskUserQuestion[];
  createdAt?: string;
}

export type AskUserStatus = 'pending' | 'answered' | 'stale';

interface Props {
  taskId: string;
  chatId: string;
  interaction: AskUserInteraction;
  status: AskUserStatus;
  answers?: AskUserAnswers;
  agentName?: string;
  readOnly?: boolean;
  onAnswered?: (requestId: string, answers: AskUserAnswers) => void;
}

function answerKey(question: AskUserQuestion): string {
  return question.answerKey ?? question.question;
}

interface AskUserDraft {
  selected: Record<string, string[]>;
  custom: Record<string, string>;
}

function askUserDraftStorageKey(taskId: string, chatId: string, toolUseId: string): string {
  return `weacon.askUserDraft:${encodeURIComponent(taskId)}:${encodeURIComponent(chatId)}:${encodeURIComponent(toolUseId)}`;
}

function readAskUserDraft(key: string): AskUserDraft {
  try {
    const stored = JSON.parse(window.localStorage.getItem(key) ?? 'null') as Partial<AskUserDraft> | null;
    const selected = stored?.selected && typeof stored.selected === 'object'
      ? Object.fromEntries(Object.entries(stored.selected).filter((entry): entry is [string, string[]] => (
        Array.isArray(entry[1]) && entry[1].every((value) => typeof value === 'string')
      )))
      : {};
    const custom = stored?.custom && typeof stored.custom === 'object'
      ? Object.fromEntries(Object.entries(stored.custom).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {};
    return { selected, custom };
  } catch {
    return { selected: {}, custom: {} };
  }
}

export function AskUserQuestionCard({
  taskId,
  chatId,
  interaction,
  status,
  answers: resolvedAnswers,
  agentName = 'Agent',
  readOnly,
  onAnswered,
}: Props) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const semantic = getSemantic(mode);
  const draftKey = askUserDraftStorageKey(taskId, chatId, interaction.toolUseId);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);
  const pending = status === 'pending' && !readOnly;

  useEffect(() => {
    const draft = readAskUserDraft(draftKey);
    setSelected(draft.selected);
    setCustom(draft.custom);
    setHydratedKey(draftKey);
  }, [draftKey]);

  useEffect(() => {
    if (hydratedKey !== draftKey) return;
    try {
      if (status === 'answered') {
        window.localStorage.removeItem(draftKey);
      } else if (Object.keys(selected).length === 0 && Object.keys(custom).length === 0) {
        window.localStorage.removeItem(draftKey);
      } else {
        const cacheableCustom = Object.fromEntries(interaction.questions
          .filter((question) => !question.isSecret && Object.hasOwn(custom, answerKey(question)))
          .map((question) => [answerKey(question), custom[answerKey(question)]])
          .filter(([, value]) => value));
        window.localStorage.setItem(draftKey, JSON.stringify({ selected, custom: cacheableCustom } satisfies AskUserDraft));
      }
    } catch {
      // Storage can be unavailable or full; answering must continue to work.
    }
  }, [custom, draftKey, hydratedKey, interaction.questions, selected, status]);

  const answers = useMemo(() => {
    const result: Array<[string, AskUserAnswer]> = [];
    for (const question of interaction.questions) {
      const key = answerKey(question);
      const customAnswer = Object.hasOwn(custom, key) ? custom[key].trim() : '';
      const values = Object.hasOwn(selected, key) ? selected[key] : [];
      if (customAnswer) result.push([key, customAnswer]);
      else if (values.length) result.push([key, question.answerKey && question.multiSelect ? values : values.join(', ')]);
    }
    return Object.fromEntries(result);
  }, [custom, interaction.questions, selected]);

  const submit = async () => {
    if (interaction.questions.some((question) => question.required !== false && !Object.hasOwn(answers, answerKey(question)))) {
      message.error('请回答卡片中的必填问题');
      return;
    }
    setSubmitting(true);
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${chatId}/interaction`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: interaction.requestId, answers }),
      });
      const body = await response.json();
      if (!body.ok) throw new Error(body.error || '提交回答失败');
      try {
        window.localStorage.removeItem(draftKey);
      } catch {
        // The answer was accepted even if local storage cleanup is unavailable.
      }
      onAnswered?.(interaction.requestId, answers);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{
      width: 'min(680px, 100%)',
      border: `1px solid ${status === 'pending' ? 'color-mix(in srgb, var(--bx-color-warning-fill) 45%, transparent)' : semantic.border}`,
      borderRadius: radius.md,
      background: semantic.bgContainer,
      overflow: 'hidden',
    }}>
      <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: space[2],
        padding: `${space[2]}px ${space[3]}px`,
        borderBottom: `1px solid ${semantic.borderSecondary}`,
        background: status === 'pending' ? 'color-mix(in srgb, var(--bx-color-warning-fill) 7%, transparent)' : semantic.bgHover,
      }}>
        <QuestionCircleOutlined style={{ color: status === 'pending' ? semantic.colorWarning : semantic.textSecondary }} />
        <Text strong>{agentName} 需要你的确认</Text>
        <BusinessTag type={status === 'pending' ? 'warning' : status === 'answered' ? 'success' : 'neutral'}>
          {status === 'pending' ? '等待回答' : status === 'answered' ? '已回答' : '已失效'}
        </BusinessTag>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: space[4], padding: space[3] }}>
        {interaction.questions.map((question) => {
          const key = answerKey(question);
          const selectedValues = Object.hasOwn(selected, key) ? selected[key] : [];
          const customValue = Object.hasOwn(custom, key) ? custom[key] : '';
          const resolved = resolvedAnswers && Object.hasOwn(resolvedAnswers, key) ? resolvedAnswers[key] : undefined;
          return (
            <div key={key}>
              <Space size={space[2]} align="start">
                <BusinessTag type="neutral">{question.header}</BusinessTag>
                <Text strong>{question.question}</Text>
                {question.required === false && <Text type="secondary">（选填）</Text>}
              </Space>
              {question.detail && <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>{question.detail}</Typography.Paragraph>}
              {resolved ? (
                <div style={{ marginTop: space[2], color: semantic.textSecondary }}>{Array.isArray(resolved) ? resolved.join('、') : resolved}</div>
              ) : (
                <div style={{ display: 'grid', gap: space[2], marginTop: space[2] }}>
                  {question.options.map((option) => {
                    const checked = selectedValues.includes(option.label);
                    const toggle = () => setSelected((current) => ({
                      ...current,
                      [key]: question.multiSelect
                        ? checked
                          ? selectedValues.filter((value) => value !== option.label)
                          : [...selectedValues, option.label]
                        : checked && question.required === false ? [] : [option.label],
                    }));
                    return (
                      <button
                        key={option.label}
                        type="button"
                        disabled={!pending}
                        onClick={toggle}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: space[2],
                          width: '100%',
                          padding: `${space[2]}px ${space[3]}px`,
                          textAlign: 'left',
                          color: semantic.textPrimary,
                          border: `1px solid ${checked ? semantic.colorPrimary : semantic.border}`,
                          borderRadius: radius.md,
                          background: checked ? semantic.bgHover : semantic.bgContainer,
                          cursor: pending ? 'pointer' : 'default',
                        }}
                      >
                        {question.multiSelect
                          ? <Checkbox checked={checked} />
                          : <Radio checked={checked} />}
                        <span>
                          <Text strong>{option.label}</Text>
                          <Text type="secondary" style={{ display: 'block', fontSize: typography.fontSize.sm }}>
                            {option.description}
                          </Text>
                          {option.preview && (
                            <pre style={{ margin: `${space[2]}px 0 0`, whiteSpace: 'pre-wrap', fontSize: typography.fontSize.xs }}>
                              {option.preview}
                            </pre>
                          )}
                        </span>
                      </button>
                    );
                  })}
                  {(question.allowCustom !== false || question.options.length === 0) && (
                    question.isSecret ? (
                      <Input.Password
                        disabled={!pending}
                        value={customValue}
                        placeholder="输入敏感答案（不会缓存）"
                        maxLength={2_000}
                        onChange={(event) => setCustom((current) => ({ ...current, [key]: event.target.value }))}
                      />
                    ) : (
                      <Input
                        disabled={!pending}
                        value={customValue}
                        placeholder="其他：输入自定义答案"
                        maxLength={2_000}
                        onChange={(event) => setCustom((current) => ({ ...current, [key]: event.target.value }))}
                      />
                    )
                  )}
                </div>
              )}
            </div>
          );
        })}
        {pending && (
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button type="primary" loading={submitting} onClick={() => void submit()}>
              提交回答
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
