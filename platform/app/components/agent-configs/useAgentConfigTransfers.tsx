'use client';
import { agentAssetFiles, assetBytes } from '../../lib/agentAssets';

import { DownloadOutlined, DownOutlined, ImportOutlined, ShareAltOutlined } from '@ant-design/icons';
import { App, Button, Dropdown, Flex, Form, Input, Modal, Segmented, Select, Typography, type MenuProps } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { withBase } from '../../lib/basePath';
import { parseAgentZip } from '../../lib/agentZip.mjs';
import { isFormValidationError, type UserAgentConfig } from '../../lib/agentConfigEditor';
import { useTeamSpace } from '../../(shell)/TeamSpaceContext';
import { useScopedConfirm } from './useScopedConfirm';
import { AgentSnapshotImport } from './AgentSnapshotImport';
import { CHAT_PROVIDERS, providerLabel, type ChatProvider } from '../../../module/tasks/providers';

const providerOptions = CHAT_PROVIDERS.map((value) => ({ value, label: providerLabel(value) }));

function TeamImportButton({ teamId, disabled, dirty, onImported, onImportZip }: {
  teamId: number;
  disabled: boolean;
  dirty: boolean;
  onImported: (agent: UserAgentConfig) => void;
  onImportZip: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <AgentSnapshotImport
      teamId={teamId}
      disabled={disabled || dirty}
      onImported={onImported}
      renderTrigger={(openSnapshot, snapshotDisabled) => (
        <Dropdown
          autoFocus
          disabled={disabled}
          placement="bottomRight"
          trigger={['click']}
          onOpenChange={setMenuOpen}
          menu={{ items: [
            { key: 'personal', label: '从个人导入', disabled: snapshotDisabled, onClick: openSnapshot },
            { key: 'zip', label: 'ZIP 导入', disabled, onClick: onImportZip },
          ] }}
        >
          <Button size="small" icon={<ImportOutlined aria-hidden="true" />}
            aria-label="导入团队 Agent" aria-haspopup="menu" aria-expanded={menuOpen}>
            导入 <DownOutlined aria-hidden="true" />
          </Button>
        </Dropdown>
      )}
    />
  );
}

export function useAgentConfigTransfers({ scope, apiBase, canWrite, selectedAgent, dirty, saving, onImported }: {
  scope: 'personal' | 'team';
  apiBase: string | null;
  canWrite: boolean;
  selectedAgent: UserAgentConfig | null;
  dirty: boolean;
  saving: boolean;
  onImported: (agent: UserAgentConfig) => void;
}) {
  const { message } = App.useApp();
  const confirm = useScopedConfirm();
  const { selectedTeam } = useTeamSpace();
  const [form] = Form.useForm<{ link: string; mode: 'symlink' | 'snapshot'; name: string; defaultProvider: ChatProvider }>();
  const [open, setOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [source, setSource] = useState<'share' | 'zip'>('share');
  const [zip, setZip] = useState<File | null>(null);
  const [shareLink, setShareLink] = useState('');
  const [sharing, setSharing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const requestId = useRef('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const confirmSwitch = (proceed: () => void) => {
    if (!dirty) { proceed(); return; }
    confirm({ title: '放弃未保存的修改？', content: '导入成功后会切换到新 Agent，当前修改会丢失。', okText: '放弃并导入', cancelText: '取消', onOk: proceed });
  };
  const importAgent = async () => {
    try {
      const values = await form.validateFields();
      let url: string;
      let payload: unknown;
      if (source === 'zip') {
        if (!zip) throw new Error('请选择 ZIP 文件');
        setImporting(true);
        const files = await parseAgentZip(zip);
        url = apiBase!;
        payload = { name: values.name, defaultProvider: values.defaultProvider, agentsMd: files.agentsMd, files: files.files, requestId: requestId.current };
      } else {
        let shareToken = values.link.trim();
        try { shareToken = new URL(shareToken).searchParams.get('share') ?? ''; } catch { /* Raw tokens are accepted. */ }
        if (!/^[A-Za-z0-9_-]{43}$/.test(shareToken)) throw new Error('请输入有效的 Agent 分享链接');
        setImporting(true);
        url = '/api/user/agent-configs/import';
        payload = { shareToken, mode: values.mode, requestId: requestId.current };
      }
      if (!alive.current) return;
      const response = await fetch(withBase(url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      const body = await response.json() as { ok?: boolean; agent?: UserAgentConfig; error?: string };
      if (!response.ok || !body.ok || !body.agent) throw new Error(body.error || '导入 Agent 失败');
      if (!alive.current) return;
      onImported(body.agent);
      setOpen(false);
      form.resetFields();
      setZip(null);
      message.success(source === 'zip' ? 'Agent 已从 ZIP 导入' : values.mode === 'symlink' ? 'Agent 已通过软链导入' : 'Agent 快照已复制');
    } catch (error) {
      if (alive.current && !isFormValidationError(error)) message.error(error instanceof Error ? error.message : String(error));
    } finally {
      if (alive.current) setImporting(false);
    }
  };
  const share = async () => {
    if (scope !== 'personal' || !apiBase || !selectedAgent || selectedAgent.readonly || dirty) return;
    setSharing(true);
    try {
      const response = await fetch(withBase(`${apiBase}/${selectedAgent.id}/share`), { method: 'POST' });
      const body = await response.json() as { ok?: boolean; shareToken?: string; error?: string };
      if (!response.ok || !body.ok || !body.shareToken) throw new Error(body.error || '创建分享链接失败');
      if (!alive.current) return;
      const url = new URL(withBase('/agents'), window.location.origin);
      url.searchParams.set('share', body.shareToken);
      setShareLink(url.toString());
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { if (alive.current) setSharing(false); }
  };
  const exportZip = async () => {
    if (!selectedAgent) return;
    setExporting(true);
    try {
      const { default: JSZip } = await import('jszip');
      const archive = new JSZip();
      archive.file('AGENTS.md', selectedAgent.agentsMd);
      for (const file of agentAssetFiles(selectedAgent)) archive.file(file.path, assetBytes(file));
      const blob = await archive.generateAsync({ type: 'blob' });
      if (!alive.current) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${selectedAgent.name.replace(/[\\/:*?"<>|]/g, '_')}.zip`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
    finally { if (alive.current) setExporting(false); }
  };
  const importDisabled = !apiBase || !canWrite || saving;
  const openImport = () => {
    if (importDisabled) return;
    confirmSwitch(() => {
      requestId.current = crypto.randomUUID();
      form.resetFields();
      form.setFieldsValue({ mode: 'symlink' });
      setSource(scope === 'team' ? 'zip' : 'share');
      setZip(null);
      setOpen(true);
    });
  };

  const importButton = scope === 'team' && selectedTeam ? (
    <TeamImportButton key={selectedTeam.id} teamId={selectedTeam.id} disabled={importDisabled} dirty={dirty}
      onImported={onImported} onImportZip={openImport} />
  ) : <Button size="small" icon={<ImportOutlined aria-hidden="true" />} aria-label="导入个人 Agent"
    disabled={importDisabled} onClick={openImport}>导入</Button>;
  const selectedItems: NonNullable<MenuProps['items']> = [
    { key: 'export', label: '导出 ZIP', icon: <DownloadOutlined />, disabled: dirty || saving || exporting, onClick: () => void exportZip() },
  ];
  if (scope === 'personal' && !selectedAgent?.readonly) {
    selectedItems.push({ key: 'share', label: '分享', icon: <ShareAltOutlined />, disabled: dirty || saving || sharing, onClick: () => void share() });
  }
  const modals = <>
    <Modal title="导入 Agent" open={open} okText="导入" cancelText="取消" confirmLoading={importing} onOk={importAgent} onCancel={() => { if (!importing) { setOpen(false); form.resetFields(); setZip(null); } }} destroyOnClose>
      <Form form={form} disabled={importing} layout="vertical" initialValues={{ mode: 'symlink' }} style={{ marginTop: 16 }}>
        {scope === 'personal' ? <Form.Item label="来源"><Segmented block value={source} onChange={setSource} options={[{ label: '分享链接', value: 'share' }, { label: 'ZIP 文件', value: 'zip' }]} /></Form.Item> : null}
        {source === 'share' && scope === 'personal' ? <>
          <Form.Item name="link" label="分享链接" rules={[{ required: true, whitespace: true, message: '请粘贴分享链接' }]}><Input autoFocus placeholder="粘贴 Agent 分享链接" /></Form.Item>
          <Form.Item name="mode" label="导入方式" rules={[{ required: true }]}><Segmented block options={[{ label: '软链', value: 'symlink' }, { label: '快照复制', value: 'snapshot' }]} /></Form.Item>
          <Typography.Text type="secondary">软链会持续读取来源 Agent 的最新配置且不可编辑；快照复制会创建一份归属于你的独立配置。</Typography.Text>
        </> : <>
          <Form.Item name="name" label="Agent 名称" rules={[{ required: true, whitespace: true, message: '请输入 Agent 名称' }, { max: 64, message: '最多 64 个字符' }]}><Input placeholder="例如：Code Reviewer" /></Form.Item>
          <Form.Item name="defaultProvider" label="默认 AI Agent" rules={[{ required: true, message: '请选择默认 AI Agent' }]}><Select options={providerOptions} /></Form.Item>
          <Form.Item label="ZIP 文件" required><input type="file" accept=".zip,application/zip" onChange={(event) => { const file = event.target.files?.[0] ?? null; setZip(file); if (file && !form.getFieldValue('name')) form.setFieldValue('name', file.name.replace(/\.zip$/i, '').slice(0, 64)); }} /></Form.Item>
          <Typography.Text type="secondary">ZIP 中需包含 AGENTS.md；保留入口所在目录下的全部文件和目录，支持任意文件类型。导入后作为独立 Agent 保存。</Typography.Text>
        </>}
      </Form>
    </Modal>
    <Modal title="分享 Agent" open={Boolean(shareLink)} footer={null} onCancel={() => setShareLink('')} destroyOnClose>
      <Flex gap={8} style={{ marginTop: 16 }}><Input readOnly value={shareLink} /><Button type="primary" onClick={() => void navigator.clipboard.writeText(shareLink).then(() => message.success('分享链接已复制'), () => message.error('复制失败，请手动复制链接'))}>复制链接</Button></Flex>
    </Modal>
  </>;
  return { importButton, selectedItems, modals, busy: importing || sharing || exporting };
}
