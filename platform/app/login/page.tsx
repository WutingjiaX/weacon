'use client';

import { useEffect, useState } from 'react';
import { Alert, Button, Flex, Form, Input, Typography } from 'antd';
import { ApartmentOutlined, ClockCircleOutlined, DesktopOutlined } from '@ant-design/icons';
import { hasWeaconSession } from './session';
import { withBase } from '../lib/basePath';
import { sanitizePostLoginPath } from '../lib/loginReturn';
import { BrandLogo } from '../components/BrandLogo';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import styles from './login.module.css';

const { Title, Text } = Typography;

export default function LoginPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [oidc, setOidc] = useState(false);
  const [local, setLocal] = useState(true);
  const [target, setTarget] = useState(withBase('/devbox'));
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setTarget(sanitizePostLoginPath(params.get('return_to'), withBase(''), withBase('/devbox')));
    if (params.has('failed')) setError('单点登录未完成，请检查账号授权。');
    void fetch(withBase('/api/auth/providers'), { cache: 'no-store' }).then(r => r.json()).then(data => {
      setOidc(Boolean(data.oidc));
      setLocal(Boolean(data.local));
    }).catch(() => setError('无法读取登录配置，请刷新重试。'));
  }, []);
  async function signIn(input: { email: string; password: string }) {
    setBusy(true);
    setError('');
    try {
      const signal = AbortSignal.timeout(20000);
      const response = await fetch(withBase('/api/auth/exchange'), {
        method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (response.ok && await hasWeaconSession(signal)) window.location.replace(target);
      else setError(response.status === 401 ? '邮箱或密码错误。' : '登录未完成，请检查服务配置及 Cookie 设置。');
    } catch {
      setError('连接失败，请重试。');
    } finally {
      setBusy(false);
    }
  }
  const { mode } = useTheme();
  const sem = getSemantic(mode);

  return (
    <main className={styles.page} style={{ background: sem.bgBase }}>
      {/* 左：品牌面板（宽屏显示，窄屏隐藏）。近黑底 + 细网格，延续无彩色语言。 */}
      <section className={styles.brand} aria-hidden="true">
        <div className={styles.grid} />
        <div className={styles.brandInner}>
          <Flex align="center" gap={space[3]}>
            <span className={styles.logoRing}><BrandLogo size={36} /></span>
            <Text style={{ color: 'var(--login-brand-strong)', fontSize: typography.fontSize.lg, fontWeight: typography.fontWeight.semibold }}>
              Weacon
            </Text>
          </Flex>
          <div>
            <Title level={1} className={styles.headline}>
              一个平台，
              <br />
              调度所有开发机与&nbsp;AI&nbsp;Agent
            </Title>
            <ul className={styles.features}>
              <li><DesktopOutlined /> 统一管理 DevBox 与本地机器，实时在线状态</li>
              <li><ApartmentOutlined /> 任务空间：Claude Code / Codex 等多 Agent 并行协作</li>
              <li><ClockCircleOutlined /> 定时运行任务，在通知中心查看结果</li>
            </ul>
          </div>
          <Text className={styles.footnote}>Weacon · Self-hosted</Text>
        </div>
      </section>

      {/* 右：登录卡片 */}
      <section className={styles.panel}>
        <div className={styles.card} style={{ background: sem.bgContainer, boxShadow: sem.shadowSm, borderColor: sem.borderSecondary }}>
          <Flex justify="center">
            <BrandLogo size={52} />
          </Flex>
          <Title level={2} style={{ margin: `${space[5]}px 0 ${space[1]}px`, fontSize: typography.fontSize.xxl - 2, letterSpacing: '-0.02em' }}>
            登录 Weacon
          </Title>
          <Text type="secondary" style={{ display: 'block', marginBottom: space[7] }}>
            登录后管理你的开发机、工作区与 AI 对话
          </Text>
          {local && (
            <Form layout="vertical" onFinish={signIn} disabled={busy} requiredMark={false} style={{ textAlign: 'start' }}>
              <Form.Item name="email" label="邮箱" rules={[{ required: true, type: 'email', message: '请输入有效邮箱' }]}>
                <Input autoComplete="username" type="email" size="large" />
              </Form.Item>
              <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
                <Input.Password autoComplete="current-password" size="large" maxLength={256} />
              </Form.Item>
              <Button type="primary" block htmlType="submit" size="large" loading={busy}>登录</Button>
            </Form>
          )}
          {oidc && <Button block size="large" type={local ? 'default' : 'primary'} style={{ marginTop: space[3] }}
            href={withBase('/api/auth/oidc/start?return_to=' + encodeURIComponent(target))}>使用单点登录</Button>}
          {!local && !oidc && <Alert type="warning" title="请先在服务器上配置登录方式。" />}
          {error && <Alert type="error" showIcon role="alert" title={error} style={{ marginTop: space[4] }} />}
        </div>
      </section>
    </main>
  );
}
