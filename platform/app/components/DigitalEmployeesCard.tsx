'use client';

import { Alert, App, Button, Card, Form, Input, List, Popconfirm, Skeleton, Space, Typography } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { withBase } from '../lib/basePath';
import type { DigitalEmployee } from '@/module/auth/digital-employees';

type Response = { ok?: boolean; available?: boolean; crossBotDelegation?: boolean; employees?: DigitalEmployee[]; error?: string };

export function DigitalEmployeesCard() {
  const { message } = App.useApp();
  const [form] = Form.useForm<{ email: string }>();
  const [employees, setEmployees] = useState<DigitalEmployee[]>([]);
  const [loading, setLoading] = useState(true);
  const [available, setAvailable] = useState(false);
  const [crossBotDelegation, setCrossBotDelegation] = useState(false);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const load = useCallback(async () => {
    const response = await fetch(withBase('/api/user/digital-employees'), { cache: 'no-store' });
    const body = await response.json() as Response;
    if (!response.ok || !body.ok) throw new Error(body.error || '加载数字员工失败');
    return body;
  }, []);
  useEffect(() => {
    let active = true;
    void load().then((body) => {
      if (active) { setEmployees(body.employees ?? []); setAvailable(body.available === true); setCrossBotDelegation(body.crossBotDelegation === true); }
    }).catch((error: unknown) => {
      if (active) message.error(error instanceof Error ? error.message : '加载失败');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [load, message]);
  const add = async ({ email }: { email: string }) => {
    setSaving(true);
    try {
      const response = await fetch(withBase('/api/user/digital-employees'), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }),
      });
      const body = await response.json() as Response;
      if (!response.ok || !body.ok) throw new Error(body.error || '添加失败');
      setEmployees(body.employees ?? []); form.resetFields(); setAdding(false);
      message.success('数字员工已添加');
    } catch (error) { message.error(error instanceof Error ? error.message : '添加失败'); }
    finally { setSaving(false); }
  };
  const remove = async (id: string) => {
    setDeleting(id);
    try {
      const response = await fetch(withBase(`/api/user/digital-employees/${id}`), { method: 'DELETE' });
      const body = await response.json() as Response;
      if (!response.ok || !body.ok) throw new Error(body.error || '删除失败');
      setEmployees((current) => current.filter((employee) => employee.id !== id));
      message.success('数字员工授权已撤销');
    } catch (error) { message.error(error instanceof Error ? error.message : '删除失败'); }
    finally { setDeleting(null); }
  };
  return <Card title="数字员工" extra={<Button onClick={() => setAdding(true)} disabled={loading || !available || adding || deleting !== null}>添加数字员工</Button>}>
    <Typography.Paragraph type="secondary">
      {crossBotDelegation
        ? '数字员工可在群聊中代表你 @ User Bot，以你的权限发起和继续协作。能否使用他人的 Bot，遵循你本人的协同权限；员工无需单独注册 Weacon 或加入开发空间。每个员工账号同时只能由一位用户授权。'
        : '数字员工可在群聊中 @ 你拥有的 User Bot，以你的权限发起和继续协作，无需先注册 Weacon 或加入开发空间。'}
      执行记录保留实际发送者身份。删除后，尚未执行的请求将重新校验授权，正在执行的任务继续运行。
    </Typography.Paragraph>
    {loading ? <Skeleton active paragraph={{ rows: 2 }} /> : !available ? <Alert type="info" message="数字员工功能暂未开放" /> : <>
      <List dataSource={employees} locale={{ emptyText: '尚未配置数字员工' }} renderItem={(employee) => <List.Item actions={[
        <Popconfirm key="delete" title="撤销该数字员工的协作权限？" onConfirm={() => remove(employee.id)}>
          <Button type="link" danger loading={deleting === employee.id} disabled={saving || (deleting !== null && deleting !== employee.id)}>删除</Button>
        </Popconfirm>,
      ]}><List.Item.Meta title={employee.email} description={`添加于 ${new Date(employee.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`} /></List.Item>} />
      {adding && <Form form={form} layout="vertical" onFinish={add}>
        <Form.Item name="email" label="企业邮箱" rules={[{ required: true, message: '请输入企业邮箱' }, { type: 'email', message: '请输入有效邮箱' }]}>
          <Input placeholder="employee@example.com" disabled={saving} autoFocus />
        </Form.Item>
        <Space><Button type="primary" htmlType="submit" loading={saving} disabled={deleting !== null}>保存</Button>
          <Button disabled={saving} onClick={() => { setAdding(false); form.resetFields(); }}>取消</Button></Space>
      </Form>}
    </>}
  </Card>;
}
