'use client';

import { DesktopOutlined } from '@ant-design/icons';
import { Flex, Typography, type ModalFuncProps } from 'antd';
import type { RunningTaskForUpdate } from '@/module/tasks/registry';
import { radius, space, typography } from '@/theme/tokens';

type AffectedMachine = { id: string; name: string; tasks: RunningTaskForUpdate[] };

export function deviceUpdateConfirmation(machines: AffectedMachine[], total: number): ModalFuncProps {
  return {
    title: '更新会中断正在运行的对话',
    width: 480,
    centered: true,
    focusable: { autoFocusButton: 'cancel' },
    cancelText: '取消',
    okText: '继续更新',
    okButtonProps: { danger: true },
    content: (
      <Flex vertical gap={space[3]}>
        <span>{total === 1 ? '以下任务正在运行，是否继续更新？'
          : `以下 ${machines.length} 台机器上有任务正在运行。是否继续更新全部 ${total} 台机器？`}</span>
        <Flex vertical gap={space[3]} role="region" aria-label="正在运行的任务" tabIndex={0} style={{
          background: 'var(--bx-bg-subtle)', borderRadius: radius.md, padding: space[3],
          maxHeight: '40dvh', overflowY: 'auto', overflowWrap: 'anywhere',
        }}>
          {machines.map(({ id, name, tasks }) => (
            <Flex key={id} vertical gap={space[1]} style={{ flexShrink: 0 }}>
              <Flex align="center" gap={space[2]}>
                <DesktopOutlined />
                <Typography.Text strong>{name}</Typography.Text>
              </Flex>
              {tasks.map(task => (
                <Flex key={task.task_id} justify="space-between" gap={space[3]} style={{ paddingInlineStart: space[5] }}>
                  <span>{task.task_name || task.task_id}</span>
                  <Typography.Text type="secondary" className="weacon-tabular"
                    style={{ flexShrink: 0, fontSize: typography.fontSize.sm }}>
                    {task.chat_count} 个对话
                  </Typography.Text>
                </Flex>
              ))}
            </Flex>
          ))}
        </Flex>
      </Flex>
    ),
  };
}
