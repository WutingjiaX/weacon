'use client';

import { BranchesOutlined } from '@ant-design/icons';
import { Typography } from 'antd';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { BusinessTag } from './BusinessTag';
import type { ClaudeBackgroundTask } from './claude-background-task-state';

export { normalizeClaudeBackgroundTasks } from './claude-background-task-state';
export type { ClaudeBackgroundTask } from './claude-background-task-state';

const { Text } = Typography;

function taskTypeLabel(taskType?: string): string {
	if (taskType === 'local_bash') return 'Bash';
	if (taskType === 'local_agent') return 'Agent';
	return '后台任务';
}

export function ClaudeBackgroundTaskBanner({ tasks }: { tasks: ClaudeBackgroundTask[] }) {
	const { mode } = useTheme();
	const s = getSemantic(mode);
	return (
		<div style={{
			padding: `${space[2]}px ${space[4]}px`,
			borderBottom: `1px solid ${s.borderSecondary}`,
			background: s.bgHover,
			display: 'flex',
			alignItems: 'flex-start',
			gap: space[2],
			flex: '0 0 auto',
		}}>
			<BranchesOutlined style={{ color: s.colorWarning, marginTop: 3 }} />
			<div style={{ minWidth: 0, flex: 1 }}>
				<Text strong style={{ display: 'block', fontSize: typography.fontSize.sm }}>
					{tasks.length > 0 ? `回复已完成，${tasks.length} 个后台任务仍在运行` : '回复已完成，当前进程正在收尾'}
				</Text>
				{tasks.length > 0 && (
					<div style={{ display: 'flex', flexDirection: 'column', gap: space[1], marginTop: space[1] }}>
						{tasks.map((task) => (
							<div key={task.taskId} style={{ display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 }}>
								<BusinessTag type="neutral" compact>{taskTypeLabel(task.taskType)}</BusinessTag>
								<Text ellipsis={{ tooltip: task.description || task.taskId }} style={{ minWidth: 0, fontSize: typography.fontSize.xs }}>
									{task.description || task.taskId}
								</Text>
								<Text code type="secondary" style={{ flexShrink: 0, borderRadius: radius.xs, fontSize: typography.fontSize.xs }}>
									{task.taskId}
								</Text>
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
