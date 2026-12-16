'use client';

import { App, Button, Dropdown, Flex, Spin, Typography, type MenuProps } from 'antd';
import { CaretRightOutlined } from '@ant-design/icons';
import { useEffect, useRef, useState } from 'react';
import { providerLabel, type ChatProvider } from '@/module/tasks/providers';
import type { AgentChatTarget } from '@/module/tasks/agent-chats';
import { withBase } from '../lib/basePath';
import { AgentChatIcon, WeaconAgentRobot } from './AgentChatIcon';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';

type Candidate = AgentChatTarget & { name: string; defaultProvider: ChatProvider };

export function AgentChatCreateMenu({ available, supported, teamId, onSelect }: {
  available: ChatProvider[];
  supported: boolean;
  teamId: number | null;
  onSelect: (target: AgentChatTarget) => void;
}) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Candidate[] | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next || items || request.current || !supported) return;
    const controller = new AbortController();
    request.current = controller;
    void fetch(withBase('/api/tasks/agent-chat-candidates'), { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.error || '加载 Agent 失败');
        if ((result.teamId ?? null) !== teamId) throw new Error('当前团队已切换，请重新打开创建菜单');
        setItems(result.agents);
      })
      .catch((error) => { if (!controller.signal.aborted) { void message.error(error.message); setItems([]); } })
      .finally(() => { request.current = null; });
  };
  const menuItems: MenuProps['items'] = !supported ? [{ key: 'unsupported', disabled: true, label: '请先升级开发机 weacon-agent' }]
    : !items ? [{ key: 'loading', disabled: true, label: <Spin size="small" /> }]
    : (['personal', 'team'] as const).flatMap((scope) => {
      if (scope === 'team' && !teamId) return [];
      const group = items.filter((item) => item.scope === scope);
      return [...(scope === 'team' ? [{ type: 'divider' as const }] : []), {
        type: 'group' as const, label: scope === 'personal' ? '个人 Agent' : '团队 Agent',
        children: group.length ? group.map((item) => {
          const enabled = available.includes(item.defaultProvider);
          return {
            key: `${scope}:${item.agentId}`, disabled: !enabled,
            label: <Flex align="center" gap={8}>
              <AgentChatIcon provider={item.defaultProvider} surface={s.bgElevated} />
              <span>{item.name}</span>
              <Typography.Text type="secondary">{providerLabel(item.defaultProvider)}{enabled ? '' : ' · 当前 DevBox 不可用'}</Typography.Text>
            </Flex>,
            onClick: () => onSelect({ scope, agentId: item.agentId, teamId: item.teamId }),
          };
        }) : [{ key: `empty:${scope}`, disabled: true, label: '暂无可用 Agent' }],
      }];
    });
  return <Dropdown menu={{ items: menuItems }} open={open} onOpenChange={changeOpen} trigger={['hover']} mouseLeaveDelay={0.22}
    placement="rightTop" align={{ offset: [space[4], 0], overflow: { adjustX: true, shiftY: true } }}>
    <Button block icon={<WeaconAgentRobot />} aria-expanded={open} aria-haspopup="menu"
      onFocus={() => changeOpen(true)}
      onClick={() => changeOpen(true)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.stopPropagation(); changeOpen(false); }
        if (event.key === 'ArrowRight') { event.preventDefault(); changeOpen(true); }
      }}>
      Agent <CaretRightOutlined aria-hidden="true" style={{ fontSize: typography.fontSize.xs, color: s.textSecondary }} />
    </Button>
  </Dropdown>;
}
