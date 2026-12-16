'use client';

import { DeleteOutlined, EditOutlined, PlusOutlined, SaveOutlined } from '@ant-design/icons';
import { Alert, App, Button, Card, Input, Select, Skeleton, Space, Switch, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { TeamConfigImportCard } from './components/TeamConfigImportCard';
import { teamApi } from './lib/teamApi';
import { TeamManagementContent } from './teams-view';
import { layout, space } from '@/theme/tokens';

const { Paragraph, Text, Title } = Typography;

export default function CollaborationConfigView() {
  useShellHeader({ title: '团队配置' }, []);
  const { message, modal } = App.useApp();
  const teamSpace = useTeamSpace();
  const teamId = teamSpace.scope.kind === 'team' ? teamSpace.scope.teamId : null;
  const readOnly = teamSpace.selectedTeam?.my_role === 'observer';
  const [prompt, setPrompt] = useState('');
  const [draft, setDraft] = useState('');
  const [injectSystemPrompt, setInjectSystemPrompt] = useState(true);
  const [draftInjectSystemPrompt, setDraftInjectSystemPrompt] = useState(true);
  const [fields, setFields] = useState<Array<{ name: string; required: boolean }>>([]);
  const [draftFields, setDraftFields] = useState<Array<{ name: string; required: boolean }>>([]);
  const [editingPrompt, setEditingPrompt] = useState(false);
  const [editingFields, setEditingFields] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const activeTeamIdRef = useRef(teamId);
  activeTeamIdRef.current = teamId;

  useEffect(() => {
    let active = true;
    setEditingPrompt(false);
    setEditingFields(false);
    setPrompt('');
    setDraft('');
    setInjectSystemPrompt(true);
    setDraftInjectSystemPrompt(true);
    setFields([]);
    setDraftFields([]);
    setSaving(false);
    setLoadFailed(false);
    if (!teamId) return () => { active = false; };
    setLoading(true);
    void teamApi.getCollaborationConfig(teamId)
      .then((config) => {
        if (!active) return;
        setPrompt(config.system_prompt);
        setDraft(config.system_prompt);
        const inject = Boolean(config.inject_system_prompt);
        setInjectSystemPrompt(inject);
        setDraftInjectSystemPrompt(inject);
        setFields(config.requirement_association_fields);
        setDraftFields(config.requirement_association_fields);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setLoadFailed(true);
        message.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [message, teamId]);

  const save = useCallback(async (section: 'prompt' | 'fields') => {
    if (!teamId || readOnly) return;
    setSaving(true);
    try {
      const config = await teamApi.updateCollaborationConfig(
        teamId,
        section === 'prompt' ? draft : prompt,
        section === 'prompt' ? draftInjectSystemPrompt : injectSystemPrompt,
        section === 'fields' ? draftFields : fields,
      );
      if (activeTeamIdRef.current !== teamId) return;
      setPrompt(config.system_prompt);
      setDraft(config.system_prompt);
      const inject = Boolean(config.inject_system_prompt);
      setInjectSystemPrompt(inject);
      setDraftInjectSystemPrompt(inject);
      setFields(config.requirement_association_fields);
      setDraftFields(config.requirement_association_fields);
      if (section === 'prompt') setEditingPrompt(false);
      else setEditingFields(false);
      message.success(section === 'prompt' ? '协同配置已保存' : '需求关联配置已保存');
    } catch (error) {
      if (activeTeamIdRef.current === teamId) {
        message.error(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setSaving(false);
    }
  }, [draft, draftFields, draftInjectSystemPrompt, fields, injectSystemPrompt, message, prompt, readOnly, teamId]);

  if (!teamId || !teamSpace.selectedTeam) return <Card title="导入团队配置">
    <Paragraph>请选择接收配置的目标团队空间；选择后会自动打开导入弹窗。</Paragraph>
    <Select placeholder="选择目标团队" style={{ minWidth: 240 }}
      options={teamSpace.teams.filter((team) => !team.archived_at && team.my_role !== 'observer').map((team) => ({ value: team.id, label: team.name }))}
      onChange={(id: number) => teamSpace.selectScope({ kind: 'team', teamId: id })} />
    {!teamSpace.loading && !teamSpace.teams.some((team) => !team.archived_at && team.my_role !== 'observer') ? <Paragraph>暂无可写团队，请先创建或加入团队空间，再打开分享链接。</Paragraph> : null}
  </Card>;
  const normalizedFieldNames = draftFields.map((field) => field.name.trim());
  const invalidFields = normalizedFieldNames.some((name) => !name)
    || new Set(normalizedFieldNames).size !== normalizedFieldNames.length;

  return (
    <div
      style={{
        maxWidth: 960,
        width: '100%',
        height: `calc(var(--weacon-viewport-height, 100vh) - ${layout.headerHeight + layout.pagePaddingY * 2}px)`,
        minHeight: 0,
        margin: '0 auto',
        padding: space[5],
        boxSizing: 'border-box',
        overflowX: 'hidden',
        overflowY: 'auto',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: space[4], width: '100%' }}>
        {loadFailed ? <Alert type="error" showIcon message="团队配置加载失败" description="请刷新页面后重试；为避免覆盖已有配置，当前页面已禁止编辑。" /> : null}
        <TeamConfigImportCard currentTeamId={teamId} readOnly={readOnly} teams={teamSpace.teams} onTargetTeamChange={(id) => teamSpace.selectScope({ kind: 'team', teamId: id })} />
        <div>
          <Title level={4} style={{ margin: 0 }}>需求关联配置</Title>
          <Paragraph type="secondary" style={{ margin: `${space[1]}px 0 0` }}>
            配置创建需求时需要填写的关联字段。每个值最长 500 字符。
          </Paragraph>
        </div>
        <Card
          title={<Text>{teamSpace.selectedTeam.name}</Text>}
          extra={!readOnly && !loadFailed && !editingPrompt ? (editingFields ? (
            <Space>
              <Button type="primary" icon={<SaveOutlined />} loading={saving} disabled={invalidFields} onClick={() => void save('fields')}>保存</Button>
              <Button disabled={saving} onClick={() => { setDraftFields(fields); setEditingFields(false); }}>取消</Button>
            </Space>
          ) : <Button icon={<EditOutlined />} onClick={() => setEditingFields(true)}>编辑</Button>) : null}
        >
          {loading ? <Skeleton active paragraph={{ rows: 3 }} /> : (editingFields ? draftFields : fields).map((field, index) => (
            <Space wrap key={index} style={{ display: 'flex', marginBottom: space[2] }}>
              <Input style={{ minWidth: 220, flex: 1 }} value={field.name} disabled={!editingFields} placeholder="关联字段名称" maxLength={128} onChange={(event) => setDraftFields((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))} />
              <Switch checked={field.required} disabled={!editingFields} checkedChildren="必填" unCheckedChildren="选填" onChange={(required) => setDraftFields((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, required } : item))} />
              {editingFields ? <Button danger type="text" icon={<DeleteOutlined />} aria-label="删除字段" onClick={() => setDraftFields((current) => current.filter((_, itemIndex) => itemIndex !== index))} /> : null}
            </Space>
          ))}
          {!loading && (editingFields ? draftFields : fields).length === 0 ? <Text type="secondary">暂无关联字段</Text> : null}
          {!loading && editingFields ? <Button type="dashed" icon={<PlusOutlined />} onClick={() => setDraftFields((current) => [...current, { name: '', required: false }])}>添加关联字段</Button> : null}
          {!loading && editingFields && new Set(normalizedFieldNames).size !== normalizedFieldNames.length ? <Paragraph type="danger" style={{ marginTop: space[2], marginBottom: 0 }}>关联字段名称不能重复</Paragraph> : null}
        </Card>
        <div>
          <Title level={4} style={{ margin: 0 }}>协同系统 Prompt</Title>
          <Paragraph type="secondary" style={{ margin: `${space[1]}px 0 0` }}>
            配置三方观察 Prompt 的编排模板。发起协同时，系统会用目标 DevBox 的实时数据替换模板变量。
          </Paragraph>
        </div>
        <Card
          title={<Text>{teamSpace.selectedTeam.name}</Text>}
          extra={!readOnly && !loadFailed && !editingFields ? (editingPrompt ? (
            <Space>
              <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={() => void save('prompt')}>保存</Button>
              <Button
                disabled={saving}
                onClick={() => {
                  setDraft(prompt);
                  setDraftInjectSystemPrompt(injectSystemPrompt);
                  setEditingPrompt(false);
                }}
              >
                取消
              </Button>
            </Space>
          ) : <Button icon={<EditOutlined />} onClick={() => setEditingPrompt(true)}>编辑</Button>) : null}
        >
          {loading ? <Skeleton active paragraph={{ rows: 8 }} /> : editingPrompt ? (
            <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
              <Space align="center">
                <Switch
                  checked={draftInjectSystemPrompt}
                  onChange={(checked) => {
                    if (checked) {
                      setDraftInjectSystemPrompt(true);
                      return;
                    }
                    modal.confirm({
                      title: '确认关闭团队 SP 注入？',
                      content: '关闭后，新发起的协同问询将使用系统默认模板，不再使用当前团队编辑的模板。',
                      okText: '确认关闭',
                      cancelText: '取消',
                      okButtonProps: { danger: true },
                      onOk: () => setDraftInjectSystemPrompt(false),
                    });
                  }}
                />
                <Text>问询时使用团队模板</Text>
              </Space>
              <Text type="secondary">
                可选模板变量：{'${不可逾越的红线}'}、{'${被观察任务上下文}'}、{'${建议的只读检查顺序}'}、{'${团队补充观察要求}'}。保存时不要求包含这些变量。
              </Text>
              <Input.TextArea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="编排三方观察 Prompt 模板"
                autoSize={{ minRows: 12, maxRows: 24 }}
                maxLength={65_536}
                showCount
              />
            </Space>
          ) : (
            <Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
              <Space align="center">
                <Switch checked={injectSystemPrompt} disabled />
                <Text>{injectSystemPrompt ? '问询时使用团队模板' : '问询时使用系统默认模板'}</Text>
              </Space>
              <Paragraph
                style={{
                  margin: 0,
                  minHeight: 240,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
                type={prompt ? undefined : 'secondary'}
              >
                {prompt}
              </Paragraph>
            </Space>
          )}
          {readOnly ? <Text type="secondary">你在当前团队中是观察者，仅可查看此配置。</Text> : null}
        </Card>
        <div>
          <Title level={4} style={{ margin: 0 }}>人员管理</Title>
          <Paragraph type="secondary" style={{ margin: `${space[1]}px 0 0` }}>
            管理团队信息、成员及成员角色。
          </Paragraph>
        </div>
        <TeamManagementContent />
      </div>
    </div>
  );
}
