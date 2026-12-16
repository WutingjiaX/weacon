import 'server-only';
import { providerLabel, type ChatProvider } from '../tasks/providers';
import { ANSWER_FIELDS_MAP_FIELD, CUSTOM_ANSWER_SUFFIX, type AnswerInteractionField } from './card-interaction-input';
import { displayChatName } from './chat-name.mjs';
import { buildResponseImageElements, sanitizeLocalImageMarkdown, type ResponseCardImage } from './response-image-content.ts';
export { buildAgentNotificationCard, type AgentNotificationCardInput } from './notification-card.ts';

const BRAND_NAME = 'Weacon';
const TITLE_LIMIT = 20;
const ANSWER_BYTE_LIMIT = 12_000;

type ReplyMode = 'text' | 'image' | 'file';

export function withBotReplyForm(card: Record<string, unknown>, quote?: ReplyMode): Record<string, unknown> {
  const hint = quote === 'text' ? '也可以用飞书「回复」这张卡片发送文字。'
    : quote === 'image' ? '也可以用飞书「回复」这张卡片发送文字或图片。'
    : '也可以用飞书「回复」这张卡片发送文字、图片或文件。';
  const body = card.body && typeof card.body === 'object' ? card.body as Record<string, unknown> : {};
  const elements = Array.isArray(body.elements) ? body.elements : [];
  return {
    ...card,
    body: {
      ...body,
      elements: [
        ...elements,
        { tag: 'hr' },
        { tag: 'markdown', content: quote ? `**继续对话**\n在下方输入文字，${hint}`
          : '**继续对话**\n直接输入内容，发送后 Agent 会在当前会话中继续执行。' },
        {
          tag: 'form',
          name: 'prompt_form',
          direction: 'vertical',
          vertical_spacing: 'large',
          elements: [
            {
              tag: 'input',
              name: 'prompt',
              required: true,
              input_type: 'multiline_text',
              rows: 3,
              auto_resize: true,
              max_rows: 8,
              max_length: 1000,
              width: 'fill',
              placeholder: { tag: 'plain_text', content: '输入要发送给 Agent 的内容' },
            },
            {
              tag: 'button',
              name: 'submit_prompt',
              text: { tag: 'plain_text', content: '发送' },
              type: 'primary_filled',
              width: 'fill',
              form_action_type: 'submit',
            },
          ],
        },
      ],
    },
  };
}

export interface ChatCompletionCardInput {
	title: string;
	answer: string;
	url: string;
	images?: ResponseCardImage[];
	imageError?: string | null;
}

export interface ChatFailureCardInput {
	title: string;
	error: string;
	provider: ChatProvider;
	url: string;
}

export interface CollaborationRequestCardInput {
  initiator: string;
  requirement: string;
  prompt: string;
  provider: ChatProvider;
  url: string;
}

export function buildScheduledTaskTriggeredCard(input: { name: string; taskName: string; provider: ChatProvider; url: string }): Record<string, unknown> {
  const provider = input.provider === 'dsh' ? 'DeepSeek Harness' : input.provider === 'codex' ? 'Codex' : input.provider === 'traex' ? 'TraeX' : input.provider === 'pi' ? 'Pi' : 'Claude Code';
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${BRAND_NAME} · 定时任务已触发` } },
    header: { template: 'blue', title: { tag: 'plain_text', content: `${BRAND_NAME} 定时任务` } },
    body: { direction: 'vertical', elements: [
      { tag: 'markdown', content: `定时任务「**${truncateCardTitle(input.name)}**」已在任务「**${input.taskName}**」中触发 **${provider}** 对话。` },
      { tag: 'markdown', content: `[打开对话](${input.url})` },
    ] },
  };
}

export function buildScheduledTaskFailureCard(input: { name: string; error: string }): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${BRAND_NAME} · 定时任务触发失败` } },
    header: { template: 'red', title: { tag: 'plain_text', content: `${BRAND_NAME} 定时任务异常` } },
    body: { direction: 'vertical', elements: [
      { tag: 'markdown', content: `定时任务「**${truncateCardTitle(input.name)}**」触发失败。` },
      { tag: 'markdown', content: truncateUtf8(input.error, ANSWER_BYTE_LIMIT).text },
    ] },
  };
}

export interface AskUserQuestionCardQuestion extends AnswerInteractionField {
  header?: string;
  question?: string;
  options?: Array<{ label?: string; description?: string }>;
  multiSelect?: boolean;
  allowCustom?: boolean;
}

export interface AskUserQuestionCardInput {
  title: string;
  provider: ChatProvider;
  questions: AskUserQuestionCardQuestion[];
  url: string;
}

export function buildAskUserQuestionCard(input: AskUserQuestionCardInput): Record<string, unknown> {
  const title = displayChatName(input.title);
  const provider = providerLabel(input.provider);
  const fields = input.questions.flatMap<Record<string, unknown>>((item, index) => {
    const fieldName = `q${index}`;
    const question = truncateUtf8(String(item.question ?? '').trim(), 1_500).text || `问题 ${index + 1}`;
    const options = Array.isArray(item.options)
      ? item.options.map((option) => ({
        label: truncateUtf8(String(option?.label ?? '').trim(), 200).text,
        description: truncateUtf8(String(option?.description ?? '').trim(), 600).text,
      })).filter((option) => option.label).slice(0, 8)
      : [];
    const heading = item.header || `问题 ${index + 1}`;
    const label = { tag: 'plain_text', content: truncateUtf8(`${item.required ? '' : '（选填）'}${heading}：${question}`, 300).text };
    if (options.length > 0) {
      const details = truncateUtf8(options.map((option, optionIndex) => {
        const choice = String.fromCharCode(65 + optionIndex);
        const description = option.description ? `\n${escapeCardMarkdown(option.description)}` : '';
        return `**${choice}：${escapeCardMarkdown(option.label)}**${description}`;
      }).join('\n\n'), 3_500);
      const controls: Record<string, unknown>[] = [{ tag: 'markdown',
        content: `**${escapeCardMarkdown(label.content)}**\n\n${details.text}${details.truncated ? '\n\n（选项说明已截断）' : ''}` }, {
        tag: item.multiSelect ? 'multi_select_static' : 'select_static',
        name: fieldName,
        required: item.required && item.allowCustom === false,
        width: 'fill',
        placeholder: { tag: 'plain_text', content: item.multiSelect ? '请选择一个或多个选项' : '请选择 A、B、C…' },
        options: options.map((option, optionIndex) => ({
          text: { tag: 'plain_text', content: `${String.fromCharCode(65 + optionIndex)} · ${option.label}` },
          value: option.label,
        })),
      }];
      if (item.allowCustom !== false) controls.push({
        tag: 'input',
        name: `${fieldName}${CUSTOM_ANSWER_SUFFIX}`,
        input_type: 'multiline_text',
        rows: 2,
        auto_resize: true,
        max_rows: 5,
        max_length: 1000,
        width: 'fill',
        placeholder: { tag: 'plain_text', content: '其他：输入自定义回答（填写后优先）' },
      });
      return controls;
    }
    return [{
      tag: 'input',
      name: fieldName,
      required: item.required,
      input_type: 'multiline_text',
      rows: 3,
      auto_resize: true,
      max_rows: 8,
      max_length: 1000,
      width: 'fill',
      placeholder: { tag: 'plain_text', content: '请输入回答' },
      label,
    }];
  });
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default', summary: { content: `${BRAND_NAME} · ${provider} 等待你的回答` } },
    header: { template: 'orange', title: { tag: 'plain_text', content: `${BRAND_NAME} 待回答` } },
    body: {
      direction: 'vertical',
      elements: [
        { tag: 'markdown', content: `当前 Chat「**${title}**」等待你的回答。` },
        {
          tag: 'form',
          name: 'answer_form',
          direction: 'vertical',
          vertical_spacing: 'large',
          elements: [
            ...fields,
            {
              tag: 'button',
              name: 'submit_answers',
              text: { tag: 'plain_text', content: '发送回答' },
              type: 'primary_filled',
              width: 'fill',
              form_action_type: 'submit',
            },
          ],
        },
        { tag: 'markdown', content: `也可以[打开会话回答](${input.url})` },
      ],
    },
  };
}

export function buildSubmittedCard(
  original: Record<string, unknown>,
  answers: Record<string, string | string[]>,
  quote?: { images: number; files: number },
): Record<string, unknown> {
  const { [ANSWER_FIELDS_MAP_FIELD]: rawAnswerFields, ...publicCard } = original;
  const answerFields = Array.isArray(rawAnswerFields) ? rawAnswerFields as AnswerInteractionField[] : [];
  const body = publicCard.body && typeof publicCard.body === 'object' ? publicCard.body as Record<string, unknown> : {};
  const elements = Array.isArray(body.elements) ? body.elements as Record<string, unknown>[] : [];
  const formIndex = elements.findIndex((element) => element.tag === 'form');
  if (formIndex < 0) return publicCard;
  const form = elements[formIndex];
  const formElements = Array.isArray(form.elements) ? form.elements as Record<string, unknown>[] : [];
  const labels = new Map<string, string>();
  let pendingLabel = '';
  for (const element of formElements) {
    if (element.tag === 'markdown' && typeof element.content === 'string') {
      pendingLabel = element.content.split('\n', 1)[0].replaceAll('*', '').trim();
      continue;
    }
    if (typeof element.name !== 'string') continue;
    const label = element.label && typeof element.label === 'object'
      ? String((element.label as Record<string, unknown>).content ?? '').trim()
      : pendingLabel;
    const fieldMatch = element.name.match(/^q(\d+)(?:_custom)?$/);
    const answerKey = fieldMatch ? answerFields[Number(fieldMatch[1])]?.answerKey : undefined;
    const key = answerKey || element.name;
    if (!labels.has(key)) labels.set(key, label || (element.name === 'prompt' ? '发送内容' : key));
    pendingLabel = '';
  }
  const text = Object.entries(answers).map(([key, answer]) => {
    const value = (Array.isArray(answer) ? answer : [answer]).map(escapeCardMarkdown).join('、');
    return `**${escapeCardMarkdown(labels.get(key) || key)}**\n${value}`;
  }).join('\n\n');
  const counts = [quote?.images && `${quote.images} 张图片`, quote?.files && `${quote.files} 个文件`].filter(Boolean);
  const submitted = quote ? {
    tag: 'markdown',
    content: `✅ **已回复**\n已通过飞书消息回复${counts.length ? ' · ' + counts.join('、') : ''}`,
  } : {
    tag: 'markdown',
    content: text ? `✅ **已发送**\n\n${truncateUtf8(text, 3_000).text}` : '✅ **已发送**',
  };
  const before = elements.slice(0, formIndex);
  // The instruction immediately above the prompt form is no longer actionable.
  if (form.name === 'prompt_form' && String(before.at(-1)?.content).startsWith('**继续对话**')) before.pop();
  return {
    ...publicCard,
    config: {
      ...(publicCard.config && typeof publicCard.config === 'object' ? publicCard.config as Record<string, unknown> : {}),
      update_multi: true,
    },
    body: { ...body, elements: [...before, submitted, ...elements.slice(formIndex + 1)] },
  };
}

function escapeCardMarkdown(value: string): string {
  return value.replaceAll('&', '&#38;').replaceAll('<', '&#60;').replaceAll('>', '&#62;')
    .replaceAll('*', '&#42;').replaceAll('_', '&#95;').replaceAll('~', '&#126;')
    .replaceAll('[', '&#91;').replaceAll(']', '&#93;').replaceAll('(', '&#40;').replaceAll(')', '&#41;');
}

export function buildCollaborationRequestCard(input: CollaborationRequestCardInput): Record<string, unknown> {
  const prompt = truncateUtf8(input.prompt.trim(), ANSWER_BYTE_LIMIT);
  const provider = input.provider === 'dsh' ? 'DeepSeek Harness' : input.provider === 'codex' ? 'Codex' : input.provider === 'traex' ? 'TraeX' : input.provider === 'pi' ? 'Pi' : 'Claude Code';
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${BRAND_NAME} · ${input.initiator} 发起协同` } },
    header: { template: 'indigo', title: { tag: 'plain_text', content: `${BRAND_NAME} 协同请求` } },
    body: {
      direction: 'vertical',
      elements: [
        { tag: 'markdown', content: `**${input.initiator}** 在需求「**${input.requirement}**」下，从自己的 Devbox 发起了一段协同对话。` },
        { tag: 'markdown', content: `目标 Agent：**${provider}**\n\n> ${prompt.text.replaceAll('\n', '\n> ')}${prompt.truncated ? '\n> （内容已截断）' : ''}` },
        { tag: 'markdown', content: `[打开协同会话](${input.url})` },
      ],
    },
  };
}

export function truncateCardTitle(value: string): string {
	const chars = Array.from(value.trim());
	return chars.length <= TITLE_LIMIT ? chars.join('') : `${chars.slice(0, TITLE_LIMIT).join('')}...`;
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
	let bytes = 0;
	let text = '';
	for (const char of value) {
		const size = Buffer.byteLength(char, 'utf8');
		if (bytes + size > maxBytes) return { text, truncated: true };
		text += char;
		bytes += size;
	}
	return { text, truncated: false };
}

export function buildChatCompletionCard(input: ChatCompletionCardInput): Record<string, unknown> {
	const title = displayChatName(input.title);
	const answer = truncateUtf8(sanitizeLocalImageMarkdown(input.answer.trim()), ANSWER_BYTE_LIMIT);
	const answerText = answer.truncated
		? `${answer.text}\n\n（回复过长，已截断，请打开完整会话查看）`
		: answer.text;
	return {
		schema: '2.0',
		config: {
			update_multi: true,
			summary: { content: `${BRAND_NAME} · ${title}` },
		},
		header: {
			template: 'indigo',
			title: { tag: 'plain_text', content: BRAND_NAME },
		},
		body: {
			direction: 'vertical',
			elements: [
				{ tag: 'div', text: { tag: 'plain_text', content: `当前 Chat「${title}」有新回复` } },
				{ tag: 'markdown', content: answerText },
				...buildResponseImageElements(input.images ?? []),
				...(input.imageError ? [{ tag: 'div', text: { tag: 'plain_text', content: input.imageError } }] : []),
				{ tag: 'markdown', content: `[点击进入平台查看详情](${input.url})` },
			],
		},
	};
}

/** No answer, error detail or dynamic title can reintroduce rejected content. */
export function buildChatNotificationFallbackCard(input: {
	url: string;
	failed: boolean;
	replyEnabled: boolean;
	quote?: ReplyMode;
}): Record<string, unknown> {
	const text = input.failed
		? '当前对话执行失败，请进入平台查看详情。'
		: '当前对话已有执行结果，请进入平台查看详情。';
	const card = {
		schema: '2.0',
		config: { update_multi: true, summary: { content: `${BRAND_NAME} · ${text}` } },
		header: {
			template: input.failed ? 'red' : 'indigo',
			title: { tag: 'plain_text', content: BRAND_NAME },
		},
		body: { elements: [
			{ tag: 'div', text: { tag: 'plain_text', content: text } },
			{ tag: 'markdown', content: `[点击进入平台查看详情](${input.url})` },
		] },
	};
	return input.replyEnabled ? withBotReplyForm(card, input.quote) : card;
}

export function buildChatFailureCard(input: ChatFailureCardInput): Record<string, unknown> {
	const title = displayChatName(input.title);
	const error = truncateUtf8(input.error.trim(), ANSWER_BYTE_LIMIT);
	const provider = input.provider === 'dsh' ? 'DeepSeek Harness' : input.provider === 'codex' ? 'Codex' : input.provider === 'traex' ? 'TraeX' : input.provider === 'pi' ? 'Pi' : 'Claude Code';
	return {
		schema: '2.0',
		config: {
			update_multi: true,
			summary: { content: `${BRAND_NAME} · ${provider} 对话异常退出` },
		},
		header: {
			template: 'red',
			title: { tag: 'plain_text', content: `${BRAND_NAME} 对话异常` },
		},
		body: {
			direction: 'vertical',
			elements: [
				{ tag: 'markdown', content: `当前 Chat「**${title}**」执行失败（${provider}）。` },
				{
					tag: 'markdown',
					content: `${error.text || '未知错误'}${error.truncated ? '\n\n（错误信息已截断）' : ''}`,
				},
				{ tag: 'markdown', content: `[打开会话查看详情](${input.url})` },
			],
		},
	};
}
