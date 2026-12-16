'use client';

import { Button, Select, Typography } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';

const { Text } = Typography;

interface DirectoryOption {
	label: string;
	value: string;
}

interface ChatWorkingDirectoryBarProps {
	chatId: string;
	cwdRepo?: string;
	value: string;
	disabled: boolean;
	onChange: (value: string, reason?: 'missing-directory') => void;
	onFocusComposer: () => void;
	onReadyChange: (chatId: string | null) => void;
}

export function ChatWorkingDirectoryBar({ chatId, cwdRepo, value, disabled, onChange, onFocusComposer, onReadyChange }: ChatWorkingDirectoryBarProps) {
	const { mode } = useTheme();
	const s = getSemantic(mode);
	const [directories, setDirectories] = useState<string[]>(['.']);
	const [loading, setLoading] = useState(false);
	const [hovered, setHovered] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [retry, setRetry] = useState(0);
	const manuallySelectedChatRef = useRef<string | null>(null);
	const valueRef = useRef(value);
	const defaultAppliedChatRef = useRef<string | null>(null);
	valueRef.current = value;

	useEffect(() => {
		onReadyChange(null);
		if (disabled) {
			setLoading(false);
			return;
		}
		const controller = new AbortController();
		setLoading(true);
		setError(null);
		setDirectories(['.']);
		void fetch(withBase(`/api/tasks/chat/${encodeURIComponent(chatId)}/directories?cwdRepo=${encodeURIComponent(cwdRepo ?? '')}`), {
			signal: controller.signal,
			cache: 'no-store',
		})
			.then((response) => response.json())
			.then((json) => {
				if (controller.signal.aborted) return;
				if (!json.ok || !Array.isArray(json.directories)) throw new Error(json.error || '工作目录加载失败');
				setDirectories(['.', ...json.directories.filter((item: unknown) => typeof item === 'string')]);
				const defaultDirectory = typeof json.defaultDirectory === 'string' && json.defaultDirectory
					? json.defaultDirectory : undefined;
				const selectedDirectoryMissing = Array.isArray(json.missingDirectories) && json.missingDirectories.some(
					(directory: unknown) => typeof directory === 'string'
						&& (valueRef.current === directory || valueRef.current.startsWith(`${directory}/`)),
				);
				// cwdPath is always relative to the task worktree root. When that root
				// contains one directory, make the repo directory explicit instead of
				// letting "." acquire a hidden single-repo meaning.
				if (selectedDirectoryMissing) {
					onChange(defaultDirectory ?? '.', 'missing-directory');
				} else if (defaultAppliedChatRef.current !== chatId
					&& manuallySelectedChatRef.current !== chatId && valueRef.current === '.' && defaultDirectory) {
					onChange(defaultDirectory);
				}
				defaultAppliedChatRef.current = chatId;
				onReadyChange(chatId);
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '工作目录加载失败');
			})
			.finally(() => { if (!controller.signal.aborted) setLoading(false); });
		return () => controller.abort();
	}, [chatId, cwdRepo, disabled, onChange, onReadyChange, retry]);

	const options = useMemo<DirectoryOption[]>(() => {
		const all = directories.includes(value) ? directories : [value, ...directories];
		return [...new Set(all)].map((directory) => ({
			value: directory,
			label: directory === '.' ? '.' : `./${directory}`,
		}));
	}, [directories, value]);

	return (
		<div
			title={disabled ? '工作目录加载中' : '选择本会话的工作目录'}
			className="chat-working-directory"
			style={{ display: 'flex', alignItems: 'center', gap: space[1], flex: 1, minWidth: 0 }}
		>
			<Select
				aria-label="当前会话工作目录"
				variant="borderless"
				size="small"
				value={value}
				disabled={disabled}
				loading={loading}
				showSearch
				optionFilterProp="label"
				options={options}
				onChange={(nextPath) => {
					manuallySelectedChatRef.current = chatId;
					onChange(nextPath);
				}}
				onInputKeyDown={(event) => {
					if (event.key !== 'Tab' || event.shiftKey) return;
					event.preventDefault();
					onFocusComposer();
				}}
				popupMatchSelectWidth={false}
				onMouseEnter={() => setHovered(true)}
				onMouseLeave={() => setHovered(false)}
				style={{ flex: 1, minWidth: 0, maxWidth: 240, color: s.textSecondary, fontSize: typography.fontSize.xs,
					borderRadius: radius.xs, background: !disabled && hovered ? s.bgHover : 'transparent', transition: 'background-color var(--bx-dur-fast) var(--bx-ease-standard)' }}
			/>
			{error && <>
				<Text type="danger" title={error} ellipsis style={{ fontSize: typography.fontSize.xs }}>目录加载失败</Text>
				<Button size="small" onClick={() => setRetry((value) => value + 1)}>重试</Button>
			</>}
		</div>
	);
}
