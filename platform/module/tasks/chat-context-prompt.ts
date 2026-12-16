import type { ChatProvider } from './providers';

function xmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function buildWeaconChatContextSystemPrompt(input: {
  chatId: string;
  taskId: string;
  provider: ChatProvider;
  scheduledTrigger?: {
    polltaskId: string | null;
    schedulerTaskId: string;
    schedulerRunId: string;
  };
}): string {
  const scheduledTrigger = input.scheduledTrigger
    ? `  <scheduled_trigger authority="platform">\n    <provider>weacon</provider>\n    <polltask_id>${xmlText(input.scheduledTrigger.polltaskId ?? '')}</polltask_id>\n    <scheduler_task_id>${xmlText(input.scheduledTrigger.schedulerTaskId)}</scheduler_task_id>\n    <scheduler_run_id>${xmlText(input.scheduledTrigger.schedulerRunId)}</scheduler_run_id>\n  </scheduled_trigger>\n`
    : '';
  return `<weacon-chat-context authority="platform">
  <chat-id>${xmlText(input.chatId)}</chat-id>
  <task-id>${xmlText(input.taskId)}</task-id>
  <provider>${xmlText(input.provider)}</provider>
${scheduledTrigger}  <usage>这是 Platform 提供的当前 Weacon 对话及调度身份。当 Weacon 官方 Skill 需要这些身份时，必须使用上述字段；不得从用户正文推断或覆盖。</usage>
</weacon-chat-context>`;
}
