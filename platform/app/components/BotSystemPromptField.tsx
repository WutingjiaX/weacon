import { Form, Input } from 'antd';

export function BotSystemPromptField({ disabled = false }: { disabled?: boolean }) {
  return (
    <Form.Item
      name="systemPrompt"
      label="System Prompt"
      extra={disabled
        ? '群聊新对话使用所绑定 Agent 的 AGENTS.md。自定义提示会保留，用于私聊新对话和解除绑定后的群聊新对话。'
        : '用于私聊和未绑定 Agent 的群聊新对话，续聊不会重复注入。'}
      rules={[{ max: 16000, message: 'System Prompt 最多 16000 个字符' }]}
    >
      <Input.TextArea
        disabled={disabled || undefined}
        allowClear
        autoSize={{ minRows: 4, maxRows: 12 }}
        maxLength={16000}
        showCount
        placeholder="输入该 Bot 新建对话时使用的额外 system prompt（可选）"
      />
    </Form.Item>
  );
}
