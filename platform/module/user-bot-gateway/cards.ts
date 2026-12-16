import 'server-only';

import { buildCallbackButton, buildPlatformActionFooter, buildPlatformLink } from './card-elements';
import { sanitizeUserBotCardMarkdown } from './card-content';
import { buildResponseImageElements } from '../lark/response-image-content.ts';
import type { TurnControlView } from './turn-controls';

export type BotCardState = 'queued' | 'processing' | 'awaiting_user' | 'conclusion' | 'error';

export interface UserBotQuestion {
	answerKey: string;
	header?: string;
	question?: string;
	options?: Array<{ label?: string; description?: string }>;
	multiSelect?: boolean;
	allowCustom?: boolean;
}

function boundedMarkdown(value: string): string {
  value = sanitizeUserBotCardMarkdown(value);
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= 24_000) return value;
  let text = bytes.subarray(0, 23_900).toString('utf8');
  if (text.endsWith('\uFFFD')) text = text.slice(0, -1);
  // A generated mention must be kept whole, including when the byte boundary
  // falls inside its opening tag or closing tag.
  for (const match of value.matchAll(/<at\b[^>]*>[\s\S]*?<\/at\s*>/gi)) {
    if (match.index >= text.length) break;
    if (match.index + match[0].length > text.length) {
      text = text.slice(0, match.index);
      break;
    }
  }
  return `${text}\n\n…结论较长，已截断。请进入平台查看完整内容。`;
}

function inlineMarkdown(value: string): string {
  return Array.from(value).slice(0, 300).join('').replace(/[\\`*_~\[\]]/g, '\\$&');
}

function boundedPlainText(value: string, limit: number): string {
  return Array.from(value).slice(0, limit).join('');
}

export function buildUserBotTurnCard(input: {
  state: BotCardState;
  content: string;
  platformUrl: string;
  images?: Array<{ imageKey: string; alt: string }>;
  imageError?: string | null;
  resumed?: boolean;
  providerQueued?: boolean;
  turnControl?: TurnControlView;
  questions?: UserBotQuestion[];
  cardActionOperatorOpenId?: string | null;
  cardActionConversationKind?: 'new_chat' | 'resume_chat' | null;
}): Record<string, unknown> {
  const awaitingUser = input.state === 'awaiting_user';
  const processing = input.state === 'processing';
  const queued = input.state === 'queued';
  const failed = input.state === 'error';
  const resumed = input.resumed === true;
  const providerQueued = queued && input.providerQueued === true;
  const control = input.turnControl;
  const terminalControl = control?.state && control.state !== 'confirming' ? control.state : undefined;
  const controlTitles = { inserted: '已插入本轮', cancelled: '已撤回', stopped: '本轮已停止', ended: '该轮已结束' };
  const title = terminalControl ? controlTitles[terminalControl]
    : control?.state === 'confirming' ? '正在确认操作'
    : awaitingUser ? '等待你的回答' : providerQueued ? '正在排队中' : queued ? '已加入队列' : processing ? '正在处理中' : failed ? '处理失败' : '处理完成';
  const initiatorElements: Record<string, unknown>[] = input.cardActionOperatorOpenId && input.cardActionConversationKind
    ? [{ tag: 'markdown', content: `由 <at id=${input.cardActionOperatorOpenId}></at> 发起的 **${input.cardActionConversationKind === 'new_chat' ? '新建' : '续聊'}对话**。` }, { tag: 'hr' }]
    : [];
  const elements: Record<string, unknown>[] = [...initiatorElements, {
    tag: 'markdown',
    content: terminalControl === 'inserted' ? '这条补充消息已被 AI Agent 接收，将与当前轮次一起处理，结果在原对话卡片中回复。'
      : terminalControl === 'cancelled' ? '已撤回这条排队消息，原飞书消息仍保留。'
      : terminalControl === 'stopped' ? '本轮处理已停止，其他排队消息仍会继续执行。'
      : terminalControl === 'ended' ? '这张卡片对应的轮次已结束。'
      : control?.state === 'confirming' ? '正在确认操作结果，请稍候，请勿重复发送消息。'
      : queued && control?.preview ? boundedMarkdown(control.preview)
      : providerQueued ? boundedMarkdown(input.content)
      : queued ? '本条消息已加入平台待发送队列；如果原有对话仍在运行，将在它结束后自动开始执行。'
      : processing ? '已收到你的消息，正在处理中，请稍候…' : boundedMarkdown(input.content),
  }];
  if (terminalControl && control?.preview) elements.unshift({ tag: 'markdown', content: boundedMarkdown(control.preview) }, { tag: 'hr' });
  if (awaitingUser && !terminalControl && control?.state !== 'confirming') {
    const fields = (input.questions ?? []).flatMap<Record<string, unknown>>((question, index) => {
      const name = `q${index}`;
      const options = (question.options ?? []).filter((option) => option.label).slice(0, 8);
      const labelText = boundedPlainText(`${question.header || `问题 ${index + 1}`}：${question.question || `问题 ${index + 1}`}`, 300);
      const label = { tag: 'plain_text', content: labelText };
      if (options.length === 0) return [{ tag: 'input', name, required: true, input_type: 'multiline_text',
        rows: 3, max_rows: 8, max_length: 1000, width: 'fill', placeholder: { tag: 'plain_text', content: '请输入回答' }, label }];
      const details = options.map((option, optionIndex) => {
        const optionLabel = boundedPlainText(option.label || '', 200);
        const description = option.description ? `\n${inlineMarkdown(boundedPlainText(option.description, 600))}` : '';
        return `**${String.fromCharCode(65 + optionIndex)}：${inlineMarkdown(optionLabel)}**${description}`;
      }).join('\n\n');
      const controls: Record<string, unknown>[] = [{ tag: 'markdown', content: `**${inlineMarkdown(labelText)}**\n\n${boundedPlainText(details, 3500)}` },
      { tag: question.multiSelect ? 'multi_select_static' : 'select_static',
        name, width: 'fill', placeholder: { tag: 'plain_text', content: question.multiSelect ? '请选择一个或多个选项' : '请选择一个选项' },
        options: options.map((option) => { const value = boundedPlainText(option.label || '', 200);
          return { text: { tag: 'plain_text', content: value }, value }; }) }];
      if (question.allowCustom !== false) controls.push({ tag: 'input', name: `${name}_custom`, input_type: 'multiline_text',
        rows: 2, max_rows: 5, max_length: 1000, width: 'fill', placeholder: { tag: 'plain_text', content: '其他：输入自定义回答（填写后优先）' } });
      return controls;
    });
    elements.splice(0, elements.length, ...initiatorElements, { tag: 'markdown', content: boundedMarkdown(input.content) }, {
      tag: 'form', name: 'user_bot_answer_form', direction: 'vertical', vertical_spacing: 'large', elements: [
        ...fields,
        { tag: 'button', name: 'submit_user_bot_answers', text: { tag: 'plain_text', content: '保存或发送回答' },
          type: 'primary_text', width: 'default', size: 'tiny', form_action_type: 'submit',
          behaviors: [{ type: 'callback', value: { action: 'submit_user_bot_answers' } }] },
      ],
    });
  }
  elements.push(...buildResponseImageElements(input.images ?? []));
  if (input.imageError) {
    elements.push({ tag: 'markdown', content: `⚠️ ${input.imageError}` });
  }
  const actions = input.platformUrl ? [buildPlatformLink(input.platformUrl)] : [];
  if (control && !terminalControl && control.state !== 'confirming') {
    if (control.error) elements.push({ tag: 'markdown', content: boundedMarkdown(control.error) });
    const button = (operation: 'stop' | 'cancel' | 'insert', text: string, type: 'default' | 'primary' | 'danger') =>
      buildCallbackButton({ action: 'control_user_bot_turn', text, type,
        value: { controlId: control.id, revision: control.revision, operation } });
    if (control.stop) {
      elements.push({ tag: 'markdown', content: '停止仅结束本轮，排队消息仍会继续执行。' });
      actions.push(button('stop', '停止', 'danger'));
    }
    if (control.cancel || control.insert) elements.push({ tag: 'markdown', content: control.insert
      ? '将在当前轮次结束后执行。可撤回本条消息，或立即插入当前轮次。' : '将在当前轮次结束后执行。可撤回本条消息。' });
    if (control.insert) actions.push(button('insert', '插入', 'primary'));
    if (control.cancel) actions.push(button('cancel', '撤回', 'default'));
  }
  elements.push(...buildPlatformActionFooter(actions));
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      summary: { content: title },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      subtitle: {
        tag: 'plain_text',
        content: terminalControl === 'inserted' ? 'AI Agent 已接收这条补充消息'
          : terminalControl ? '' : queued && control ? '将在当前轮次结束后执行'
          : providerQueued ? 'TraeX 正在等待模型资源'
          : resumed
          ? (queued ? '等待续聊原有对话' : processing ? '正在续聊原有对话' : failed ? '续聊原有对话失败' : '本轮已续聊原有对话')
          : processing ? 'AI Agent 正在处理你的消息' : '',
      },
      template: terminalControl ? (terminalControl === 'inserted' ? 'green' : 'grey')
        : awaitingUser || providerQueued ? 'orange' : queued || processing ? 'blue' : failed ? 'red' : 'green',
    },
    body: {
      direction: 'vertical',
      elements,
    },
  };
}

export function buildUserBotWorktreeCard(input: {
  state: BotCardState;
  content: string;
  platformUrl: string;
  retryable?: boolean;
  reselectable?: boolean;
  templateLabel?: string;
  actionRevision?: string;
  selection?: { options: Array<{ id: number; label: string }>; templateRequired?: boolean;
    devboxes?: Array<{ id: string; label: string }>; providers?: Array<{ id: string; label: string }> };
  welcomeActions?: Array<{ type: 'new_chat' | 'url' | 'webhook'; label: string; value: string }>;
}): Record<string, unknown> {
  const ready = input.state === 'conclusion';
  const failed = input.state === 'error';
  const title = input.selection ? (input.selection.devboxes || input.selection.providers ? '选择运行环境' : '选择仓库模板') : ready ? 'Worktree Ready' : failed ? 'Worktree 初始化失败' : '正在初始化 Worktree';
  const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: boundedMarkdown(input.content) }];
  const actions = input.platformUrl ? [buildPlatformLink(input.platformUrl, '查看任务详情')] : [];
  const revision = input.actionRevision ? { revision: input.actionRevision } : {};
  if (input.templateLabel) elements.unshift({ tag: 'markdown', content: `**仓库模板：** ${inlineMarkdown(input.templateLabel)}` });
  if (input.selection) {
    const fields: Record<string, unknown>[] = [];
    let complete = true;
    const select = (name: string, label: string, options: Array<{ id: string | number; label: string }>) => {
      if (!options.length) {
        complete = false;
        fields.push({ tag: 'markdown', content: `暂无可用的${label}，请先在 Weacon 配置后刷新列表。` });
        return;
      }
      fields.push({ tag: 'markdown', content: `**${label}**` },
        { tag: 'select_static', name, required: true, width: 'fill',
          placeholder: { tag: 'plain_text', content: `请选择${label}` },
          options: options.map((option) => ({ text: { tag: 'plain_text', content: option.label }, value: String(option.id) })) });
    };
    if (input.selection.devboxes) select('devbox', 'DevBox', input.selection.devboxes);
    if (input.selection.providers) select('ai_agent', 'AI Agent', input.selection.providers);
    if (input.selection.templateRequired !== false) select('repository_template', '仓库模板', input.selection.options);
    fields.push({ tag: 'markdown', content: '所选运行环境仅用于本群。模板所属团队将作为本群需求所属的团队。仅 Bot 所有者可以确认初始化。' });
    if (complete) fields.push({ tag: 'button', name: 'confirm_group_template', text: { tag: 'plain_text', content: '确认并初始化' },
      type: 'primary_text', width: 'default', size: 'tiny', form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { ...revision, action: 'confirm_group_template' } }] });
    elements.push({ tag: 'form', name: 'group_template_form', direction: 'vertical', elements: fields });
    actions.push(buildCallbackButton({ action: 'refresh_group_templates', text: '刷新配置', type: 'default', value: revision }));
  }
  if (ready) {
    input.welcomeActions?.forEach((action, actionIndex) => {
      elements.push({ tag: 'hr' });
      if (action.type === 'url') {
        elements.push({ tag: 'button', text: { tag: 'plain_text', content: action.label }, type: 'default', width: 'fill',
          behaviors: [{ type: 'open_url', default_url: action.value }] });
        return;
      }
      const actionName = action.type === 'new_chat' ? 'start_worktree_welcome_chat' : 'trigger_worktree_welcome_webhook';
      elements.push(buildCallbackButton({
        action: actionName,
        text: action.label,
        type: action.type === 'new_chat' ? 'primary' : 'default',
        value: { actionIndex },
      }));
    });
  }
  if (failed && input.retryable === true) {
    actions.push(
      buildCallbackButton({
        action: 'retry_group_worktree',
        value: revision,
        text: '重新初始化',
        type: 'primary',
      }),
    );
  }
  if (failed && input.reselectable) actions.push(buildCallbackButton({ action: 'reselect_group_template', text: '重新选择运行环境', type: 'default', value: revision }));
  elements.push(...buildPlatformActionFooter(actions));
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: {
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: input.selection ? '确认配置后开始初始化' : ready ? '仓库与初始化脚本已准备完成' : failed ? '修复失败原因后可重新初始化' : '正在创建仓库并执行初始化脚本' },
      template: ready ? 'green' : failed ? 'red' : 'blue',
    },
    body: { direction: 'vertical', elements },
  };
}

export function buildUserBotHelpCard(input: {
  content: string;
  actions: Array<{ type: 'new_chat' | 'url' | 'webhook'; label: string; value: string }>;
}): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: boundedMarkdown(input.content) }];
  input.actions.forEach((action, actionIndex) => {
    elements.push({ tag: 'hr' });
    if (action.type === 'url') {
      elements.push({ tag: 'button', text: { tag: 'plain_text', content: action.label }, type: 'default', width: 'fill',
        behaviors: [{ type: 'open_url', default_url: action.value }] });
      return;
    }
    const actionName = action.type === 'new_chat' ? 'start_user_bot_help_chat' : 'trigger_user_bot_help_webhook';
    elements.push(buildCallbackButton({
      action: actionName,
      text: action.label,
      type: action.type === 'new_chat' ? 'primary' : 'default',
      value: { actionIndex },
    }));
  });
  return { schema: '2.0', config: { update_multi: true, summary: { content: 'Bot 使用帮助' } },
    header: { title: { tag: 'plain_text', content: 'Bot 使用帮助' }, template: 'blue' },
    body: { direction: 'vertical', elements } };
}

export interface GroupArchiveCardContent {
  stage: 'searching' | 'ready' | 'archiving' | 'complete' | 'error';
  requirement?: { id: number; name: string };
  tasks: Array<{
    taskId: string;
    name: string;
    devbox: string;
    status: 'pending' | 'archiving' | 'archived' | 'failed';
  }>;
  jobIds?: string[];
  error?: string;
}

export function buildGroupArchiveCard(input: GroupArchiveCardContent): Record<string, unknown> {
  const searching = input.stage === 'searching';
  const archiving = input.stage === 'archiving';
  const complete = input.stage === 'complete';
  const failed = input.stage === 'error';
  const title = searching ? '正在搜索 Task'
    : archiving ? '正在归档 Task'
      : complete ? 'Task 已全部归档'
        : failed ? 'Task 归档失败' : '确认归档需求 Task';
  const elements: Record<string, unknown>[] = [];
  if (searching) {
    elements.push({ tag: 'markdown', content: '正在查找当前群聊对应的需求和 DevBox Task，请稍候…' });
  } else {
    elements.push({
      tag: 'markdown',
      content: `**需求：** ${inlineMarkdown(input.requirement?.name || '未找到')}\n**DevBox Task：** ${input.tasks.length} 个`,
    });
    if (input.tasks.length > 0) {
      const marker = { pending: '', archiving: ' · 🔄 归档中', archived: ' · ✅ 已归档', failed: ' · ❌ 归档失败' } as const;
      elements.push({
        tag: 'markdown',
        content: input.tasks.map((task, index) => (
          `${index + 1}. **${inlineMarkdown(task.name)}**${marker[task.status]}\n   DevBox：${inlineMarkdown(task.devbox)}`
        )).join('\n'),
      });
    } else {
      elements.push({ tag: 'markdown', content: '当前需求下没有可归档的 DevBox Task。' });
    }
    if (input.error) elements.push({ tag: 'markdown', content: `⚠️ ${boundedMarkdown(input.error)}` });
    if (input.stage === 'ready' && input.tasks.length > 0) {
      elements.push(
        ...buildPlatformActionFooter([buildCallbackButton({
          action: 'confirm_group_archive',
          text: '确认归档全部 Task',
          type: 'danger',
          confirm: {
            title: { tag: 'plain_text', content: '确认归档？' },
            text: { tag: 'plain_text', content: '归档会保存 commit 并释放所有 Task worktree，且不支持恢复。' },
          },
        })]),
      );
    }
  }
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: {
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: complete ? '按钮已关闭' : archiving ? '请勿重复操作' : '' },
      template: failed ? 'red' : complete ? 'green' : archiving || searching ? 'blue' : 'orange',
    },
    body: { direction: 'vertical', elements },
  };
}
