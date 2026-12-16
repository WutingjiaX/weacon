'use client';
import { ExportOutlined } from '@ant-design/icons';
import { App, Button, Card, Checkbox, Modal, Space, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { TEAM_CONFIG_MODULES, type TeamConfigImportModule } from '@/module/team-config-import/types';
import { teamApi } from '../lib/teamApi';
const labels = { scripts: '脚本管理', repositories: '脚本配置', repositoryTemplates: '仓库模板' };
export function TeamConfigExportCard({ teamId, readOnly }: { teamId: number; readOnly: boolean }) {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [modules, setModules] = useState<TeamConfigImportModule[]>(TEAM_CONFIG_MODULES);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const exportConfig = async () => {
    setBusy(true);
    try { const result = await teamApi.exportTeamConfig(teamId, modules); if (active.current) setUrl(result); }
    catch (error) { if (active.current) message.error(error instanceof Error ? error.message : String(error)); }
    finally { if (active.current) setBusy(false); }
  };
  return <>
    <Card title="导出团队配置" extra={!readOnly && <Button icon={<ExportOutlined />} onClick={() => { setUrl(''); setOpen(true); }}>导出</Button>}>
      <Typography.Text type="secondary">选择配置类别并生成分享链接，其他用户可通过链接导入到自己的团队空间。</Typography.Text>
    </Card>
    <Modal title="导出团队配置" open={open} okText="导出" cancelText="关闭" confirmLoading={busy}
      okButtonProps={{ disabled: readOnly || !modules.length }} onOk={() => void exportConfig()} onCancel={() => { if (!busy) setOpen(false); }}>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Checkbox.Group disabled={busy} value={modules} options={TEAM_CONFIG_MODULES.map((value) => ({ value, label: labels[value] }))}
          onChange={(values) => { setModules(values as TeamConfigImportModule[]); setUrl(''); }} />
        <Typography.Text type="secondary">持有链接的用户无需加入此空间即可导入所选类别。链接读取来源空间的最新配置，接收方可减少导入类别。</Typography.Text>
        {url && <Typography.Paragraph copyable={{ text: url }} style={{ wordBreak: 'break-all' }}>{url}</Typography.Paragraph>}
      </Space>
    </Modal>
  </>;
}
