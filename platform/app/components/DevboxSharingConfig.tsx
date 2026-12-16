'use client';

import { useCallback, useState } from 'react';
import { App, Select, Space, Switch, Typography } from 'antd';
import { useTeamSpace } from '../(shell)/TeamSpaceContext';
import { withBase } from '../lib/basePath';
import { space, typography } from '@/theme/tokens';

const { Text } = Typography;

interface SharedTeam {
  id: number;
  name: string;
}

interface DevboxSharingConfigProps {
  agentId: string;
  manageable: boolean;
  sharedTeams: SharedTeam[];
}

export function DevboxSharingConfig({ agentId, manageable, sharedTeams }: DevboxSharingConfigProps) {
  const { message } = App.useApp();
  const teamSpace = useTeamSpace();
  const [enabled, setEnabled] = useState(sharedTeams.length > 0);
  const [teamIds, setTeamIds] = useState(sharedTeams.map((team) => team.id));
  const [saving, setSaving] = useState(false);

  const save = useCallback(async (nextTeamIds: number[]) => {
    const previous = teamIds;
    setTeamIds(nextTeamIds);
    setSaving(true);
    try {
      const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/sharing`), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ teamIds: nextTeamIds }),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error || '保存共享配置失败');
      setTeamIds((body.teams as SharedTeam[]).map((team) => team.id));
      message.success(nextTeamIds.length ? '团队共享配置已保存' : '团队共享已关闭');
    } catch (error) {
      setTeamIds(previous);
      setEnabled(previous.length > 0);
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [agentId, message, teamIds]);

  if (!manageable) {
    return <Text type="secondary">共享 DevBox · 通过 {sharedTeams.map((team) => team.name).join('、') || '团队'} 使用</Text>;
  }

  return (
    <div>
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: enabled ? space[3] : 0 }}>
        <div>
          <Text strong style={{ fontSize: typography.fontSize.md }}>团队共享</Text>
          <Text type="secondary" style={{ display: 'block', fontSize: typography.fontSize.xs }}>
            团队成员可以使用这台 DevBox 创建自己的任务和对话
          </Text>
        </div>
        <Switch
          aria-label="团队共享"
          checked={enabled}
          loading={saving}
          onChange={(checked) => {
            setEnabled(checked);
            if (!checked) void save([]);
          }}
        />
      </Space>
      {enabled ? (
        <Select
          mode="multiple"
          allowClear
          showSearch
          optionFilterProp="label"
          maxTagCount="responsive"
          value={teamIds}
          loading={saving}
          disabled={saving}
          placeholder="选择共享团队"
          style={{ width: '100%' }}
          options={teamSpace.teams
            .filter((team) => !team.archived_at && team.my_role !== 'observer')
            .map((team) => ({ value: team.id, label: team.name }))}
          onChange={(nextTeamIds) => void save(nextTeamIds)}
        />
      ) : null}
    </div>
  );
}
