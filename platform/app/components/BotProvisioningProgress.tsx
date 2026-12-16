'use client';

import { CheckOutlined, ClockCircleOutlined, CloseOutlined, LoadingOutlined, QrcodeOutlined } from '@ant-design/icons';
import { Alert, Progress, QRCode, Typography } from 'antd';
import type { CSSProperties } from 'react';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import type { UserBot } from './userBotTypes';
import styles from './BotProvisioningProgress.module.css';

export interface BotProvisioning {
  id: string;
  status: 'waiting' | 'scanned' | 'provisioning' | 'complete' | 'expired' | 'failed';
  qrValue?: string;
  message: string;
  appId?: string;
  bot?: UserBot;
  steps: Array<{ key: string; title: string; status: 'wait' | 'process' | 'finish' | 'error'; description?: string }>;
  warnings: string[];
}

const { Text } = Typography;

export function BotProvisioningProgress({ provisioning }: { provisioning: BotProvisioning }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const { status, steps } = provisioning;
  const completed = steps.filter((step) => step.status === 'finish').length;
  const percent = steps.length ? Math.round(completed / steps.length * 100) : 0;
  const activeStep = steps.find((step) => step.status === 'process' || step.status === 'error');
  const failed = status === 'failed';
  const expired = status === 'expired';
  const complete = status === 'complete';
  const running = status === 'provisioning';
  const statusColor = failed ? s.colorError : expired ? s.colorWarning : complete ? s.colorSuccess : s.colorPrimary;
  const title = failed ? '创建未完成' : expired ? '二维码已过期' : complete ? '机器人已创建' : activeStep?.title ?? '准备创建机器人';
  const summaryIcon = failed ? <CloseOutlined /> : expired ? <ClockCircleOutlined /> : complete ? <CheckOutlined /> : running ? <LoadingOutlined className={styles.spinner} /> : <QrcodeOutlined />;
  const variables = {
    '--bot-progress-border': s.borderSecondary,
    '--bot-progress-gap': `${space[3]}px`,
    '--bot-progress-padding': `${space[4]}px`,
  } as CSSProperties;

  return (
    <section className={styles.panel} style={variables} aria-label="机器人创建进度">
      <div className={styles.summary}>
        <span className={styles.summaryIcon} style={{ color: statusColor, background: s.bgHover, borderRadius: radius.md }} aria-hidden="true">{summaryIcon}</span>
        <div className={styles.summaryText} role="status" aria-live="polite" aria-atomic="true">
          <div style={{ color: s.textPrimary, fontWeight: typography.fontWeight.semibold, fontSize: typography.fontSize.md }}>{title}</div>
          <div className={styles.message} style={{ color: s.textSecondary }}>{provisioning.message}</div>
        </div>
      </div>

      {provisioning.qrValue ? (
        <div className={styles.qrPanel}>
          <QRCode value={provisioning.qrValue} size={180} status={expired ? 'expired' : 'active'} />
          <Text type="secondary">{status === 'scanned' ? '已扫码，请在手机端确认' : expired ? '请重新生成二维码后扫码' : '使用飞书扫码，确认后自动创建'}</Text>
        </div>
      ) : null}

      <div className={styles.card} style={{ borderRadius: radius.md }}>
        <div className={styles.progressHeading}>
          <Text strong>创建进度</Text>
          <Text type="secondary" style={{ fontSize: typography.fontSize.sm }}>已完成 {completed} / {steps.length} 步</Text>
        </div>
        <Progress aria-label={`已完成 ${completed} / ${steps.length} 步`} percent={percent} showInfo={false} size="small" status={failed ? 'exception' : complete ? 'success' : 'normal'} strokeColor={statusColor} railColor={s.bgActive} />
        <ol className={styles.steps}>
          {steps.map((step, index) => {
            const isCurrent = step.status === 'process';
            const isError = step.status === 'error';
            const isFinished = step.status === 'finish';
            const interrupted = isCurrent && (expired || failed);
            const highlighted = isCurrent || isError;
            const stepExpired = highlighted && expired;
            const stepFailed = !stepExpired && (isError || (isCurrent && failed));
            const color = stepExpired ? s.colorWarning : stepFailed ? s.colorError : isFinished ? s.colorSuccess : isCurrent ? s.colorPrimary : s.textTertiary;
            const label = isFinished ? '已完成' : stepExpired ? '已过期' : stepFailed ? '失败' : isCurrent ? (running ? '进行中' : status === 'waiting' ? '待扫码' : '待确认') : '待执行';
            return (
              <li key={step.key} className={styles.step} aria-current={isCurrent ? 'step' : undefined} style={{ background: highlighted ? s.bgHover : undefined, borderRadius: radius.sm }}>
                <span className={styles.stepIcon} style={{ color, borderColor: highlighted ? color : s.border, background: isCurrent && !interrupted ? s.colorPrimary : s.bgContainer, ...(isCurrent && !interrupted ? { color: s.textInverse } : {}) }} aria-hidden="true">
                  {isFinished ? <CheckOutlined /> : stepExpired ? <ClockCircleOutlined /> : stepFailed ? <CloseOutlined /> : isCurrent && running ? <LoadingOutlined className={styles.spinner} /> : index + 1}
                </span>
                <span className={styles.stepTitle} style={{ color: step.status === 'wait' ? s.textTertiary : s.textPrimary, fontWeight: highlighted ? typography.fontWeight.medium : typography.fontWeight.regular }}>{step.title}</span>
                <span className={styles.stepStatus} style={{ color: highlighted ? color : s.textTertiary }}>{label}</span>
              </li>
            );
          })}
        </ol>
        {provisioning.appId ? (
          <div className={styles.appId}>
            <Text type="secondary" copyable={{ text: provisioning.appId }} style={{ fontSize: typography.fontSize.sm, fontFamily: typography.fontFamilyCode }}>App ID：{provisioning.appId}</Text>
          </div>
        ) : null}
      </div>

      {provisioning.warnings.map((warning) => <Alert key={warning} showIcon type="warning" title="部分开放平台配置需要人工确认" description={warning} />)}
      {failed ? <Alert showIcon type="error" title="自动创建未完成" description={provisioning.appId ? '应用已经创建，请勿重复创建。请复制 App ID 后到开放平台检查配置；取得 App Secret 后可使用“绑定已有应用”恢复。' : '请根据上方失败步骤检查登录态或开放平台权限后重试。'} /> : null}
    </section>
  );
}
