'use client';

import { Alert, Avatar, Button, Card, Flex, Form, Input, Typography } from 'antd';
import { useState } from 'react';

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

export default function LoginPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const login = async (values: { email: string; password: string }) => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(BASE + '/api/auth/exchange', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(values),
      });
      if (!response.ok) throw new Error('Login failed');
      const path = new URLSearchParams(window.location.search).get('return_to') || BASE + '/';
      window.location.assign(path.startsWith(BASE + '/') && !path.startsWith('//') && !/[\\\r\n]/.test(path) ? path : BASE + '/');
    } catch {
      setError('登录失败，请核对看板账号和密码。');
      setBusy(false);
    }
  };
  return <main className="login-shell"><Card className="login-card">
    <Flex vertical align="center">
      <Avatar shape="square" size={58} className="brand-mark">W</Avatar>
      <Typography.Text className="eyebrow">WEACON</Typography.Text>
      <Typography.Title level={1}>平台指标中心</Typography.Title>
      <Typography.Paragraph type="secondary">请使用看板专用账号登录</Typography.Paragraph>
    </Flex>
    <Form layout="vertical" onFinish={login}>
      <Form.Item name="email" label="邮箱" rules={[{ required: true, type: 'email' }]}>
        <Input autoComplete="username" type="email" />
      </Form.Item>
      <Form.Item name="password" label="密码" rules={[{ required: true }]}>
        <Input.Password autoComplete="current-password" />
      </Form.Item>
      <Button type="primary" htmlType="submit" block loading={busy}>登录</Button>
    </Form>
    {error && <Alert type="error" showIcon message={error} />}
  </Card></main>;
}
