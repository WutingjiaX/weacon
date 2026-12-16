'use client';

import { ImportOutlined } from '@ant-design/icons';
import { App, Button, Form, Input, Modal, Select, Typography } from 'antd';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTeamSpace } from '../../(shell)/TeamSpaceContext';
import { withBase } from '../../lib/basePath';
import { isFormValidationError, type UserAgentConfig } from '../../lib/agentConfigEditor';
import { canManageTeamAgent } from '../../../module/agent-configs/types';

export function AgentSnapshotImport({ source, teamId, disabled, onImported, renderTrigger }: {
  source?: UserAgentConfig | null;
  teamId?: number;
  disabled?: boolean;
  onImported: (agent: UserAgentConfig) => void;
  renderTrigger?: (openImport: () => void, disabled: boolean) => ReactNode;
}) {
  const { message } = App.useApp();
  const { teams } = useTeamSpace();
  const writableTeams = teams.filter((team) => canManageTeamAgent(team.my_role) && !team.archived_at);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [sources, setSources] = useState<UserAgentConfig[]>([]);
  const [form] = Form.useForm<{ sourceId: number; teamId: number; name: string }>();
  const requestId = useRef('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useEffect(() => {
    if (!open || !teamId) return;
    const controller = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const response = await fetch(withBase('/api/user/agent-configs'), { cache: 'no-store', signal: controller.signal });
        const body = await response.json() as { ok?: boolean; agents?: UserAgentConfig[]; error?: string };
        if (!response.ok || !body.ok) throw new Error(body.error || '加载个人 Agent 失败');
        if (!controller.signal.aborted) setSources(body.agents ?? []);
      } catch (error) {
        if (!controller.signal.aborted) message.error(error instanceof Error ? error.message : String(error));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [open, teamId, message]);

  const submit = async () => {
    try {
      const values = await form.validateFields();
      if (!alive.current) return;
      const selected = source ?? sources.find((agent) => agent.id === values.sourceId);
      if (!selected) throw new Error('请选择个人 Agent');
      setImporting(true);
      const response = await fetch(withBase(`/api/teams/${teamId ?? values.teamId}/agent-configs/import-from-personal`), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceId: selected.id, sourceVersion: selected.version, name: values.name, requestId: requestId.current }),
      });
      const body = await response.json() as { ok?: boolean; agent?: UserAgentConfig; error?: string };
      if (!response.ok || !body.ok || !body.agent) throw new Error(body.error || '导入团队失败');
      if (!alive.current) return;
      setOpen(false);
      onImported(body.agent);
      message.success('已创建独立的团队 Agent 快照');
    } catch (error) {
      if (alive.current && !isFormValidationError(error)) message.error(error instanceof Error ? error.message : String(error));
    } finally {
      if (alive.current) setImporting(false);
    }
  };

  const importDisabled = Boolean(disabled || (teamId ? !writableTeams.some((team) => team.id === teamId) : !source || !writableTeams.length));
  const openImport = () => {
    if (importDisabled) return;
    requestId.current = crypto.randomUUID();
    form.resetFields();
    form.setFieldsValue({ name: source?.name, teamId: writableTeams.length === 1 ? writableTeams[0].id : undefined });
    setSources([]);
    setOpen(true);
  };

  return <>
    {renderTrigger ? renderTrigger(openImport, importDisabled) : (
      <Button size={teamId ? 'small' : 'middle'} icon={<ImportOutlined />} disabled={importDisabled} onClick={openImport}>
        {teamId ? '从个人导入' : '导入到团队'}
      </Button>
    )}
    <Modal title={teamId ? '从个人 Agent 导入' : '导入到团队'} open={open} okText="快照导入" cancelText="取消" confirmLoading={importing} onOk={submit} onCancel={() => { if (!importing) setOpen(false); }} destroyOnClose>
      <Form form={form} disabled={importing} layout="vertical" style={{ marginTop: 16 }}>
        {!source ? <Form.Item name="sourceId" label="个人 Agent" rules={[{ required: true, message: '请选择个人 Agent' }]}><Select loading={loading} showSearch optionFilterProp="label" placeholder="选择个人列表中的 Agent" options={sources.map((agent) => ({ value: agent.id, label: `${agent.name}${agent.readonly ? '（只读引用）' : ''}` }))} onChange={(id) => form.setFieldValue('name', sources.find((agent) => agent.id === id)?.name)} /></Form.Item> : null}
        {!teamId ? <Form.Item name="teamId" label="目标团队" rules={[{ required: true, message: '请选择团队' }]}><Select placeholder="选择目标团队" options={writableTeams.map((team) => ({ value: team.id, label: team.name }))} /></Form.Item> : null}
        <Form.Item name="name" label="团队 Agent 名称" rules={[{ required: true, whitespace: true, message: '请输入名称' }, { max: 64, message: '最多 64 个字符' }]}><Input maxLength={64} /></Form.Item>
        <Typography.Text type="secondary">复制当前已保存的 AGENTS.md 和全部文件资产。团队副本可独立编辑，后续与个人配置互不影响。</Typography.Text>
      </Form>
    </Modal>
  </>;
}
