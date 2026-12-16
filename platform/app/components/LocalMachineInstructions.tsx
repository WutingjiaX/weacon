'use client';

import type { ConnectionType } from '../lib/devboxBinding';
import { CopyOutlined, DesktopOutlined, ReloadOutlined } from '@ant-design/icons';
import { Button, Tag, Typography } from 'antd';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';

const { Paragraph, Text } = Typography;

export function LocalMachineInstructions({ connectionType, commands, refreshing, countdown, onRefresh }: {
  connectionType: ConnectionType;
  commands: string[];
  refreshing: boolean;
  countdown: string;
  onRefresh: () => void;
}) {
  const outbound = connectionType === 'ws' || connectionType === 'local';
  const { mode } = useTheme();
  const s = getSemantic(mode);

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: space[3], marginBottom: space[6] }}>
        <div style={{
          display: 'grid', placeItems: 'center', width: 36, height: 36, flexShrink: 0,
          background: s.bgBase, border: `1px solid ${s.border}`, borderRadius: radius.md,
        }}>
          <DesktopOutlined style={{ fontSize: typography.fontSize.xl }} />
        </div>
        <div>
          <Text strong>连接开发机</Text>
          <Tag style={{ marginInlineStart: space[2] }}>{outbound ? 'WebSocket' : 'HTTP'}</Tag>
          <Paragraph type="secondary" style={{ margin: 0, fontSize: typography.fontSize.sm }}>
            在目标机器的 <Typography.Link href="https://github.com/WutingjiaX/weacon" target="_blank" rel="noreferrer">Weacon 源码目录</Typography.Link> 执行以下命令。需要 Node.js 24 和 pnpm 11。
            {outbound ? '设备主动连接平台，无需开放入站端口。' : '平台须能通过可信网络访问此设备的 HTTP 端口。'}
            {connectionType === 'local' && '本地设备不开放浏览器终端。需要远程 Shell 时请选择出站开发机。'}
          </Paragraph>
        </div>
      </div>
      <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {['安装依赖并构建 Agent 和 CLI', '启动连接', '看到提示后粘贴设备密钥并按回车，请勿分享'].map((title, index) => (
          <li key={title} style={{ display: 'flex', gap: space[3], marginTop: index ? space[6] : 0 }}>
            <span style={{
              display: 'grid', placeItems: 'center', flexShrink: 0, width: 24, height: 24,
              border: `1px solid ${s.border}`, borderRadius: radius.full, fontSize: typography.fontSize.sm,
            }}>
              {index + 1}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Paragraph style={{ marginBottom: space[3], lineHeight: '24px' }}>{title}</Paragraph>
              <Paragraph
                copyable={{ text: commands[index], icon: [<CopyOutlined key="copy" style={{ color: s.textTertiary }} />] }}
                style={{
                  margin: 0, padding: space[3], background: s.bgBase,
                  border: `1px solid ${s.border}`, borderRadius: radius.sm,
                  fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.sm,
                  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: typography.lineHeight.relaxed,
                }}
              >
                {index === 2 ? '••••••••••••••••' : commands[index]}
              </Paragraph>
              {index === 2 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2], marginTop: space[2] }}>
                  <Text type="secondary" style={{ flex: 1, fontSize: typography.fontSize.xs }}>
                    凭证有效期 10 分钟，每 9 分钟自动刷新 · {countdown}
                  </Text>
                  <Button type="text" size="small" icon={<ReloadOutlined />} loading={refreshing} onClick={onRefresh}>
                    手动刷新
                  </Button>
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
      <Paragraph type="secondary" style={{ margin: `${space[5]}px 0 0 36px`, fontSize: typography.fontSize.sm }}>
        连接成功后，即可在开发机列表中看到这台机器。
      </Paragraph>
    </>
  );
}
