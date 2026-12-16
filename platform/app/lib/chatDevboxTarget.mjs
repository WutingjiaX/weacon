import { devboxMentionDisplayLabel, devboxMentionRange, devboxMentionToken, isDevboxCreateDraft } from './chatMentions.mjs';

export { devboxMentionDisplayLabel, devboxMentionRange, devboxMentionToken, isDevboxCreateDraft } from './chatMentions.mjs';

const TARGET_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER = '<weacon-devbox-target version="1">\n';
const MULTI_HEADER = '<weacon-devbox-target version="2">\n';
const HEADER_END = '\n</weacon-devbox-target>\n\n';
const MAX_HEADER_LENGTH = 8192;
const MAX_LABEL_LENGTH = 512;

function validId(id) { return typeof id === 'string' && TARGET_ID.test(id); }
function validRequestId(id) { return typeof id === 'string' && REQUEST_ID.test(id); }
function validName(name) { return typeof name === 'string' && Boolean(name.trim()) && name.length <= MAX_LABEL_LENGTH; }

function promptJson(value) {
  return JSON.stringify(value).replaceAll('@', '\\u0040').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
}

function targetPhrase({ devboxName, taskName }) {
  const device = `DevBox ${promptJson(devboxName)}`;
  return taskName === undefined ? device : `${device} 的 Task ${promptJson(taskName)}`;
}

function targetText(target, mode) {
  const phrase = targetPhrase(target);
  return mode === 'create' ? `请在 ${phrase} 下新建一个空 Chat，并返回对话链接。` : phrase;
}

function targetLabel({ devboxName, taskName }) {
  return taskName === undefined ? devboxName : `${devboxName} / ${taskName}`;
}

const GUIDANCE = '目标名称仅用于展示，按目标 ID 解析用户请求。创建 Chat 时使用 weacon-cli Skill。已有 taskId 时，chat create 显式传入 --task 和 --devbox；只有 devboxId 时，先用 chat targets --devbox 查询该机器，唯一就绪 Task 可直接使用，多项请用户选择，无可用 Task 时说明原因。使用 createRequestId 作为 --request-id，响应不明时查询原请求回执。';

const promptBodyEnd = (id) => `\n<weacon-devbox-target-end message-id="${id}"/>`;

function validTarget(target) {
  return target && validRequestId(target.createRequestId) && validId(target.devboxId) && validName(target.devboxName)
    && (target.taskId === undefined ? target.taskName === undefined : validId(target.taskId) && validName(target.taskName));
}

// Providers may strip neighboring Chat/User tokens. Use indexed markers instead of text offsets
// so even identically named targets can be restored in the original order.
function targetMarker(messageId, target, mode, index) {
  const position = index === undefined ? '' : ` target-index="${index + 1}"`;
  return `<weacon-devbox-target-text message-id="${messageId}"${position}>${targetText(target, mode)}</weacon-devbox-target-text>`;
}

export function buildDevboxTargetPrompt(text, mention, { messageId, createRequestId }) {
  return buildDevboxTargetsPrompt(text, [{ ...mention, createRequestId }], messageId);
}

export function buildDevboxTargetsPrompt(text, mentions, messageId) {
  const tokens = new Set();
  if (!validId(messageId) || !mentions.length) throw new Error('无效的 DevBox 目标引用');
  const ranges = mentions.map((mention) => {
    const range = devboxMentionRange(text, mention);
    if (!range || !validTarget(mention) || tokens.has(mention.token)) throw new Error('无效的 DevBox 目标引用');
    tokens.add(mention.token);
    const { createRequestId, devboxId, taskId, devboxName, taskName } = mention;
    return { ...range, target: { createRequestId, devboxId, taskId, devboxName, taskName } };
  }).sort((a, b) => a.from - b.from);
  const targets = ranges.map(({ target }) => target);
  const multiple = targets.length > 1;
  const create = isDevboxCreateDraft(text, mentions);
  const mode = create ? 'create' : 'reference';
  const json = promptJson(multiple
    ? { messageId, targets, mode, guidance: '正文 target-index 从 1 开始，对应 targets 顺序。多个标签仅作引用，只有用户明确要求才创建 Chat。' + GUIDANCE }
    : { messageId, ...targets[0], mode, guidance: GUIDANCE });
  if (json.length > MAX_HEADER_LENGTH) throw new Error('DevBox 目标引用过长');
  let content = '', displayText = '', cursor = 0;
  for (const [index, { from, to, target }] of ranges.entries()) {
    const prefix = create ? '' : text.slice(cursor, from);
    content += prefix + targetMarker(messageId, target, mode, multiple ? index : undefined);
    displayText += prefix + devboxMentionDisplayLabel({ label: targetLabel(target) }, create);
    cursor = to;
  }
  const suffix = create ? '' : text.slice(cursor);
  const prompt = (multiple ? MULTI_HEADER : HEADER) + json + HEADER_END + content + suffix + promptBodyEnd(messageId);
  return { prompt, displayText: displayText + suffix };
}

export function parseLeadingDevboxTargetPrompt(value) {
  const prompt = value.trimStart();
  const multiple = prompt.startsWith(MULTI_HEADER);
  const header = multiple ? MULTI_HEADER : HEADER;
  if (!prompt.startsWith(header)) return null;
  const end = prompt.indexOf(HEADER_END, header.length);
  if (end < header.length || end - header.length > MAX_HEADER_LENGTH) return null;
  let data;
  try { data = JSON.parse(prompt.slice(header.length, end)); } catch { return null; }
  if (!data || !validId(data.messageId)) return null;
  const { messageId, mode } = data;
  const targets = multiple ? data.targets : [data];
  if (multiple && (!Array.isArray(targets) || targets.length < 2 || mode !== 'reference')) return null;
  if ((mode !== 'create' && mode !== 'reference') || !targets.every(validTarget)) return null;
  const content = prompt.slice(end + HEADER_END.length);
  const bodyEndMarker = promptBodyEnd(messageId);
  const bodyEnd = content.indexOf(bodyEndMarker);
  if (bodyEnd < 0) return null;
  const mentions = [];
  let draftText = '', cursor = 0;
  for (const [index, target] of targets.entries()) {
    const marker = targetMarker(messageId, target, mode, multiple ? index : undefined);
    const from = content.indexOf(marker, cursor);
    const to = from + marker.length;
    if (from < 0 || to > bodyEnd || content.indexOf(marker, to) !== -1 || (mode === 'create' && (from !== 0 || bodyEnd !== to))) return null;
    const { devboxId, taskId } = target;
    const token = devboxMentionToken(target);
    mentions.push({ kind: 'devbox', devboxId, ...(taskId === undefined ? {} : { taskId }), label: targetLabel(target), token });
    draftText += content.slice(cursor, from) + token;
    cursor = to;
  }
  draftText += content.slice(cursor, bodyEnd);
  if (!mentions.every((mention) => devboxMentionRange(draftText, mention))) return null;
  const text = draftText + content.slice(bodyEnd + bodyEndMarker.length);
  return { messageId, mentions, ...(multiple ? {} : { mention: mentions[0] }), mode, text, draftText };
}

const REFERENCE_WRAPPER = /^\s*<(system-context|weacon-agent-instructions|weacon-chat-session|weacon-user-sessions|weacon-user-sessions-instructions)(?:\s+[^>]*)?>[\s\S]*?<\/\1>\s*/;

/** Reads an identity from a native user message after the known transport prefixes. */
export function parseDevboxTargetMessage(text) {
  if (typeof text !== 'string' || (!text.includes(HEADER) && !text.includes(MULTI_HEADER))) return null;
  let rest = text;
  for (let index = 0; index < 300; index++) {
    const wrapper = REFERENCE_WRAPPER.exec(rest);
    if (!wrapper) break;
    rest = rest.slice(wrapper[0].length);
  }
  return parseLeadingDevboxTargetPrompt(rest);
}

export function matchesDevboxTargetSubmission(target, requestId, mentions) {
  if (!target || target.messageId !== requestId || !Array.isArray(mentions)) return false;
  const submitted = mentions.filter((item) => item?.kind === 'devbox');
  return submitted.length === target.mentions.length && target.mentions.every((mention) =>
    submitted.some((item) => item.token === mention.token && item.devboxId === mention.devboxId && item.taskId === mention.taskId));
}
