/** Extract only native message bodies. Never grep serialized protocol metadata. */
type Row = Record<string, unknown>;
export interface GrepText { role: 'user' | 'assistant' | 'tool'; text: string; textField: string }
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
function visible(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => {
    const block = row(part);
    return ['text', 'input_text', 'output_text'].includes(String(block.type)) && typeof block.text === 'string' ? block.text : '';
  }).filter(Boolean).join('\n');
}
/** Every character is visited at most once, including unterminated tags/attributes. */
function* promptTags(text: string) {
  let position = 0;
  while (position < text.length) {
    const start = text.indexOf('<', position);
    if (start < 0) return;
    let i = start + 1;
    const closing = text[i] === '/';
    if (closing) i++;
    const nameStart = i;
    if (!/[A-Za-z]/.test(text[i] ?? '')) { position = start + 1; continue; }
    while (i < text.length && /[A-Za-z0-9_-]/.test(text[i])) i++;
    const name = text.slice(nameStart, i);
    if (i < text.length && !/[\s/>]/.test(text[i])) { position = i; continue; }
    let quote = '';
    while (i < text.length) {
      const char = text[i];
      if (!quote && (char === '<' || char === '>')) break;
      if (char === quote) quote = '';
      else if (!quote && (char === '"' || char === "'")) quote = char;
      i++;
    }
    position = i;
    if (i >= text.length) return;
    if (text[i] === '<') continue;
    position = i + 1;
    yield { name, closing, selfClosing: text[i - 1] === '/', start, end: position };
  }
}
function userBody(text: string): string {
  if (text.startsWith('# AGENTS.md instructions for ')) return '';
  const suppressed: string[] = [], output: string[] = [];
  let end = 0, currentStart: number | undefined;
  for (const token of promptTags(text)) {
    const { name, closing, selfClosing } = token;
    if (name === 'feishu-current-request') {
      if (closing && currentStart !== undefined) return text.slice(currentStart, token.start).trim();
      if (!closing && !selfClosing && !suppressed.length) currentStart = token.end;
    }
    const protectedTag = name.startsWith('weacon-') || name.startsWith('feishu-') || name === 'environment_context';
    if (!suppressed.length) {
      output.push(text.slice(end, token.start));
      if (!protectedTag) output.push(text.slice(token.start, token.end));
    }
    if (protectedTag && !closing && !selfClosing) suppressed.push(name);
    else if (closing && suppressed.at(-1) === name) suppressed.pop();
    end = token.end;
  }
  if (!suppressed.length) output.push(text.slice(end));
  return output.join('').trim();
}
export function sessionGrepTexts(provider: string, value: unknown, sessionId?: string): GrepText[] {
  const record = row(value), output: GrepText[] = [];
  const add = (role: GrepText['role'], text: string, textField: string) => {
    const body = role === 'user' ? userBody(text) : text;
    if (body) output.push({ role, text: body, textField });
  };
  const message = (input: Row, field: string) => {
    const role = input.role;
    if (role === 'user' || role === 'assistant') add(role, visible(input.content), `${field}.content`);
    if (role === 'tool' || role === 'toolResult') add('tool', visible(input.content), `${field}.content`);
    if (Array.isArray(input.content)) input.content.forEach((raw, index) => {
      const block = row(raw);
      if (block.type === 'tool_use' || block.type === 'toolCall') add('tool', JSON.stringify(block.input ?? block.arguments ?? {}), `${field}.content[${index}].${block.type === 'toolCall' ? 'arguments' : 'input'}`);
      if (block.type === 'tool_result') add('tool', visible(block.content), `${field}.content[${index}].content`);
    });
  };
  const response = (payload: Row, field: string) => {
    if (payload.type === 'message') message(payload, field);
    if (['function_call', 'custom_tool_call'].includes(String(payload.type))) add('tool', String(payload.arguments ?? payload.input ?? ''), `${field}.${payload.type === 'custom_tool_call' ? 'input' : 'arguments'}`);
    if (['function_call_output', 'custom_tool_call_output'].includes(String(payload.type))) add('tool', visible(payload.output), `${field}.output`);
  };
  if (provider === 'claude-code') {
    if (['user', 'assistant'].includes(String(record.type)) && record.isMeta !== true) message(row(record.message), 'message');
  } else if (provider === 'codex' || provider === 'traex') {
    // event_msg repeats response_item and includes reasoning/system notifications.
    if (record.type === 'response_item') response(row(record.payload), 'payload');
    if (provider === 'traex' && record.type === 'history_mutation') {
      const payload = row(record.payload);
      if (payload.operation === 'append' && Array.isArray(payload.items)) payload.items.forEach((item, index) => response(row(item), `payload.items[${index}]`));
    }
  } else if (provider === 'pi') {
    if (record.type === 'message') message(row(record.message), 'message');
  } else if (provider === 'dsh' && record.type === 'native-event' && (!sessionId || record.sessionId === sessionId)) {
    const event = row(record.event), data = row(event.data);
    if (event.surfaceOp === 'replace') return output;
    if (event.type === 'user/message' && row(data.source).kind === 'user') add('user', visible(data.content), 'event.data.content');
    if (event.type === 'assistant/message') add('assistant', visible(row(data.message).content), 'event.data.message.content');
    if (event.type === 'tool/call') add('tool', typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {}), 'event.data.arguments');
    if (event.type === 'tool/result') add('tool', visible(row(data.message).content), 'event.data.message.content');
  }
  return output;
}
