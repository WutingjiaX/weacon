'use client';
import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Card, Checkbox, Form, Input, Modal, Popconfirm, Select, Space, Switch, Tag, Typography } from 'antd';
import { MinusCircleOutlined, PlusOutlined } from '@ant-design/icons';
import { withBase } from '../lib/basePath';
import type { ApiModel, ApiProvider, ApiSettings } from '@/module/codex-api/types';

const emptyModel = (): ApiModel => ({ id: '', name: '', enabled: true, images: false, efforts: [] });
interface ProviderForm { name: string; baseUrl: string; apiKey?: string; models: ApiModel[] }

export function CodexApiSettingsCard() {
  const { message } = App.useApp();
  const [settings, setSettings] = useState<ApiSettings>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<ApiProvider | null>();
  const [form] = Form.useForm<ProviderForm>();
  const load = useCallback(async () => {
    try {
      const response = await fetch(withBase('/api/user/codex-api'), { cache: 'no-store' });
      const result = await response.json();
      if (!result.ok) throw new Error(result.error);
      setSettings(result.settings); setError('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : '加载失败'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function update(body: Record<string, unknown>) {
    if (busy || !settings) return;
    setBusy(true);
    try {
      const response = await fetch(withBase('/api/user/codex-api'), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, revision: settings.revision }) });
      const result = await response.json();
      if (!result.ok) throw new Error(result.error);
      if (result.settings) setSettings(result.settings);
      if (body.operation === 'save') { setEditing(undefined); form.resetFields(); }
    } catch (failure) { message.error(failure instanceof Error ? failure.message : '操作失败'); await load(); }
    finally { setBusy(false); }
  }
  function edit(provider: ApiProvider | null) {
    setEditing(provider);
    form.setFieldsValue(provider ? { name: provider.name, baseUrl: provider.baseUrl, apiKey: '', models: provider.models }
      : { name: 'LiteLLM Proxy', baseUrl: '', apiKey: '', models: [emptyModel()] });
  }
  return <Card title="Codex 个人 API 模型" loading={!settings && !error}
    extra={<Switch aria-label="启用 Codex 个人 API 模型" checked={settings?.enabled ?? false} loading={busy} disabled={!settings?.available} onChange={(enabled) => void update({ operation: 'toggle', enabled })} />}>
    <Space direction="vertical" style={{ width: '100%' }}>
      <Typography.Paragraph type="secondary">
        使用你自己的 API Key 和额度。默认关闭，手动添加模型并保存后，开启即可使用。
        Key 加密保存，仅显示尾号。关闭后禁止新 API 轮次，已开始的回复可继续完成。
        由开发机直连 LiteLLM。图片和推理档位按服务商能力配置。
      </Typography.Paragraph>
      {error && <Alert type="error" message={error} action={<Button onClick={() => void load()}>重试</Button>} />}
      {settings && !settings.available && <Alert type="info" message="个人 API 模型暂未开放，请等待平台升级完成" />}
      {settings?.providers.map((provider) => <Card key={provider.id} size="small" title={provider.name}
        extra={<Space><Typography.Text type="secondary">Key ····{provider.keySuffix}</Typography.Text>
          <Button disabled={busy} onClick={() => edit(provider)}>编辑 / 替换 Key</Button>
          <Popconfirm title="删除服务商及其模型？已有对话和历史保留。" disabled={busy} onConfirm={() => update({ operation: 'delete', providerId: provider.id })}><Button danger disabled={busy}>删除</Button></Popconfirm>
        </Space>}>
        <Typography.Paragraph type="secondary">{provider.baseUrl}</Typography.Paragraph>
        <Space direction="vertical" style={{ width: '100%' }}>
          {provider.models.map((model) => <Space key={model.id} wrap>
            <Typography.Text strong>{model.name}</Typography.Text><Typography.Text code>{model.id}</Typography.Text>
            <Tag>{model.enabled ? '已启用' : '已停用'}</Tag>
            {model.images && <Tag>图片</Tag>}{model.efforts.map((effort) => <Tag key={effort}>{effort}</Tag>)}
          </Space>)}
          {!provider.models.length && <Typography.Text type="secondary">请编辑并添加模型</Typography.Text>}
        </Space>
      </Card>)}
      <Button icon={<PlusOutlined />} disabled={!settings?.available || busy} onClick={() => edit(null)}>添加服务商</Button>
    </Space>
    <Modal title={editing ? '编辑服务商' : '添加服务商'} open={editing !== undefined} width={800} confirmLoading={busy} okText="保存" cancelText="取消"
      onCancel={() => { if (!busy) { setEditing(undefined); form.resetFields(); } }}
      onOk={() => void form.validateFields().then((value) => update({ operation: 'save', providerId: editing?.id, ...value })).catch(() => {})}>
      <Form form={form} layout="vertical" disabled={busy}>
        <Form.Item name="name" label="服务商名称" rules={[{ required: true }]}><Input maxLength={200} /></Form.Item>
        <Form.Item name="baseUrl" label="Base URL（HTTPS，包含 /v1 等 API 前缀）" rules={[{ required: true }]}><Input maxLength={2048} /></Form.Item>
        <Form.Item name="apiKey" label={editing ? `替换 API Key（留空保留 ····${editing.keySuffix}）` : 'API Key'} rules={[{ required: !editing }]}>
          <Input.Password autoComplete="new-password" maxLength={4096} />
        </Form.Item>
        <Typography.Paragraph type="secondary">手动填写服务商提供的 Model ID，保存后即可在对话中选择启用的模型。</Typography.Paragraph>
        <Form.List name="models">{(fields, { add, remove }) => <Space direction="vertical" style={{ width: '100%' }}>
          {fields.map((field) => <Card key={field.key} size="small" extra={<Button aria-label="移除模型" icon={<MinusCircleOutlined />} onClick={() => remove(field.name)} />}>
            <Form.Item name={[field.name, 'id']} label="真实 Model ID" rules={[{ required: true }]}>
              <Input placeholder="输入 Model ID" maxLength={200} />
            </Form.Item>
            <Form.Item name={[field.name, 'name']} label="显示名称" rules={[{ required: true }]}><Input maxLength={200} /></Form.Item>
            <Form.Item name={[field.name, 'efforts']} label="支持的推理档位（自行声明，留空使用服务商默认）">
              <Select mode="multiple" options={['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((value) => ({ value }))} />
            </Form.Item>
            <Space><Form.Item name={[field.name, 'enabled']} valuePropName="checked"><Checkbox>启用模型</Checkbox></Form.Item>
              <Form.Item name={[field.name, 'images']} valuePropName="checked"><Checkbox>支持图片输入（自行声明）</Checkbox></Form.Item></Space>
          </Card>)}
          <Button onClick={() => add(emptyModel())} disabled={fields.length >= 30}>手动添加模型</Button>
        </Space>}</Form.List>
      </Form>
    </Modal>
  </Card>;
}
