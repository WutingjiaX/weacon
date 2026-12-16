'use client';

import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Input, Space, Typography, message } from 'antd';
import { superAdminApi } from './lib/superAdminApi';

const { Paragraph, Text } = Typography;

export function SuperAdminUserBotPrompt() {
  const [api, contextHolder] = message.useMessage();
  const [systemPrompt, setSystemPrompt] = useState('');
  const [savedPrompt, setSavedPrompt] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const prompt = await superAdminApi.userBotSystemPrompt();
      setSystemPrompt(prompt);
      setSavedPrompt(prompt);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => void load(), [load]);

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const prompt = await superAdminApi.updateUserBotSystemPrompt(systemPrompt);
      setSystemPrompt(prompt);
      setSavedPrompt(prompt);
      api.success('User Bot System Prompt 已保存');
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {contextHolder}
      <div>
        <Text strong>User Bot 全局 System Prompt</Text>
        <Paragraph type="secondary" style={{ margin: '6px 0 0' }}>
          注入每个 User Bot 新对话，并与 Bot 自己配置的 System Prompt 共同生效。
        </Paragraph>
      </div>
      {error ? <Alert type="error" showIcon message="配置处理失败" description={error} /> : null}
      <Input.TextArea
        value={systemPrompt}
        onChange={(event) => setSystemPrompt(event.target.value)}
        autoSize={{ minRows: 10, maxRows: 24 }}
        maxLength={16_000}
        showCount
        disabled={loading || saving}
        placeholder="请输入 User Bot 全局 System Prompt"
      />
      <Space>
        <Button type="primary" loading={saving} disabled={loading || !systemPrompt.trim() || systemPrompt === savedPrompt} onClick={save}>
          保存配置
        </Button>
        <Button disabled={loading || saving || systemPrompt === savedPrompt} onClick={() => setSystemPrompt(savedPrompt)}>
          撤销修改
        </Button>
      </Space>
    </Space>
  );
}
