'use client';

import { CopyOutlined } from '@ant-design/icons';
import { App, Button, Tooltip } from 'antd';
import { useEffect, useState } from 'react';
import { withBase } from '../lib/basePath';

interface ShellResumeButtonProps {
	chatId: string;
	providerLabel: string;
	running: boolean;
	readOnly: boolean;
}

export function ShellResumeButton({ chatId, providerLabel, running, readOnly }: ShellResumeButtonProps) {
	const { message } = App.useApp();
	const [resume, setResume] = useState<{ chatId: string; command: string | null } | null>(null);

	useEffect(() => {
		if (readOnly) return;
		let cancelled = false;
		void (async () => {
			try {
				const res = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/resume-command`), { cache: 'no-store' });
				const json = await res.json();
				if (!cancelled) {
					setResume({
						chatId,
						command: json.ok && typeof json.resumeCommand === 'string' && json.resumeCommand ? json.resumeCommand : null,
					});
				}
			} catch {
				if (!cancelled) setResume({ chatId, command: null });
			}
		})();
		return () => { cancelled = true; };
	}, [chatId, readOnly, running]);

	const resumeCommand = resume?.chatId === chatId ? resume.command : null;
	if (!resumeCommand || readOnly) return null;

	const copyCommand = async () => {
		try {
			await navigator.clipboard.writeText(resumeCommand);
			message.success('Shell Resume 命令已复制');
		} catch {
			message.error('复制失败，请检查浏览器剪贴板权限');
		}
	};

	return (
		<Tooltip title={`复制 Shell 命令：进入当前工作目录，并用完整权限续接这个 ${providerLabel} 对话`}>
			<Button
				type="text"
				size="small"
				icon={<CopyOutlined />}
				onClick={() => void copyCommand()}
				aria-label={`复制在 Shell 中续接当前 ${providerLabel} 对话的命令`}
			/>
		</Tooltip>
	);
}
