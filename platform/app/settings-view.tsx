'use client';

import { App, Card, Skeleton, Space, Switch, Typography } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { useShellHeader } from './(shell)/ShellContext';
import { withBase } from './lib/basePath';
import { space } from '@/theme/tokens';
import { DigitalEmployeesCard } from './components/DigitalEmployeesCard';
import { CodexApiSettingsCard } from './components/CodexApiSettingsCard';

const { Paragraph, Text, Title } = Typography;

// Weacon Platform — 个人设置页（{basePath}/settings）
// ===========================================================================
// 用户维度的个人配置。入口在左下角头像 popover 的「个人设置」。首个配置项是
// 「Subagent 后台派发」开关，读写 /api/user/settings（owner-scoped）。开关决定
// send/turn 时是否给各 Provider 的顶层主会话挂载 dispatch_subagent。
// 页面预留后续更多个人配置项。
// ===========================================================================

export default function SettingsView() {
  useShellHeader({ title: '个人设置' }, []);
  const { message } = App.useApp();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [subagentEnabled, setSubagentEnabled] = useState(false);
  const [claudeAutoContinueSaving, setClaudeAutoContinueSaving] = useState(false);
  const [claudeAutoContinueEnabled, setClaudeAutoContinueEnabled] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void fetch(withBase('/api/user/settings'))
      .then((res) => res.json())
      .then((body: {
        ok?: boolean;
        settings?: { subagentEnabled?: boolean; claudeAutoContinueEnabled?: boolean };
        error?: string;
      }) => {
        if (!active) return;
        if (!body.ok) throw new Error(body.error || '加载失败');
        setSubagentEnabled(Boolean(body.settings?.subagentEnabled));
        setClaudeAutoContinueEnabled(Boolean(body.settings?.claudeAutoContinueEnabled));
      })
      .catch((error: unknown) => {
        if (active) message.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [message]);

  const toggleClaudeAutoContinue = useCallback(async (next: boolean) => {
    setClaudeAutoContinueSaving(true);
    setClaudeAutoContinueEnabled(next);
    try {
      const res = await fetch(withBase('/api/user/settings'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claudeAutoContinueEnabled: next }),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        settings?: { claudeAutoContinueEnabled?: boolean };
        error?: string;
      };
      if (!body.ok) throw new Error(body.error || '保存失败');
      setClaudeAutoContinueEnabled(Boolean(body.settings?.claudeAutoContinueEnabled));
    } catch (error) {
      setClaudeAutoContinueEnabled(!next);
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setClaudeAutoContinueSaving(false);
    }
  }, [message]);

  const toggleSubagent = useCallback(async (next: boolean) => {
    setSaving(true);
    // 乐观更新，失败回滚。
    setSubagentEnabled(next);
    try {
      const res = await fetch(withBase('/api/user/settings'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subagentEnabled: next }),
      });
      const body = (await res.json()) as { ok?: boolean; settings?: { subagentEnabled?: boolean }; error?: string };
      if (!body.ok) throw new Error(body.error || '保存失败');
      setSubagentEnabled(Boolean(body.settings?.subagentEnabled));
    } catch (error) {
      setSubagentEnabled(!next);
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [message]);

  return (
    <Space direction="vertical" size={space[4]} style={{ width: '100%' }}>
      <DigitalEmployeesCard />
      <CodexApiSettingsCard />
      <Card title="Subagent 后台派发">
        {loading ? (
          <Skeleton active paragraph={{ rows: 2 }} />
        ) : (
          <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
            <Space align="start" size={space[3]} style={{ width: '100%', justifyContent: 'space-between' }}>
              <Space direction="vertical" size={0} style={{ flex: 1, minWidth: 0 }}>
                <Text strong>启用 Subagent MCP 工具</Text>
                <Paragraph type="secondary" style={{ margin: 0 }}>
                  开启后，Claude Code、Pi、TraeX 和 Codex 对话均可通过 <Text code>dispatch_subagent</Text> 派发后台子会话。
                  子会话使用与主对话相同的 Agent；主对话可立即继续处理其他工作。子会话完成后，其结论会作为
                  一条新消息自动回到主对话。subagent 作为同任务下的独立会话出现在左侧列表中。
                </Paragraph>
              </Space>
              <Switch checked={subagentEnabled} loading={saving} onChange={toggleSubagent} />
            </Space>
          </Space>
        )}
      </Card>
      <Card title="Claude Code 意外退出续连">
        {loading ? (
          <Skeleton active paragraph={{ rows: 2 }} />
        ) : (
          <Space align="start" size={space[3]} style={{ width: '100%', justifyContent: 'space-between' }}>
            <Space direction="vertical" size={0} style={{ flex: 1, minWidth: 0 }}>
              <Text strong>自动续连 Claude Code 对话</Text>
              <Paragraph type="secondary" style={{ margin: 0 }}>
                开启后，当 Claude Code 意外以退出码 1 结束且原会话仍可恢复时，平台会自动发送
                “继续”。单次任务最多连续自动续连 3 次，主动终止和交互拒绝不会触发。
              </Paragraph>
            </Space>
            <Switch
              checked={claudeAutoContinueEnabled}
              loading={claudeAutoContinueSaving}
              onChange={toggleClaudeAutoContinue}
            />
          </Space>
        )}
      </Card>
    </Space>
  );
}
