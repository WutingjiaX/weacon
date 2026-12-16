'use client';

import { Children, isValidElement, memo, type CSSProperties, type ReactNode, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { SemanticTokens } from '@/theme/tokens';
import { radius, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { requestDevboxFile, requestWorktreeFile } from '../lib/rightPanelPreferences';
import styles from './ChatMarkdown.module.css';
import { relativeFileLink } from '../lib/relativeFileLink.mjs';

interface ChatMarkdownProps {
	content: string;
	semantic: SemanticTokens;
	chatId?: string;
	linkColor?: string;
}

const INLINE_IMAGE_EXTENSIONS = new Set(['avif', 'bmp', 'gif', 'ico', 'jpeg', 'jpg', 'png', 'svg', 'webp']);

function safeWeaconResourcePath(path: string | null): string | null {
	if (!path || /[\\\0]/.test(path)) return null;
	const segments = path.split('/');
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
	return path;
}

function linkedWeaconResource(href: string | undefined): string | null {
	if (!href) return null;
	try {
		const url = new URL(href, 'https://weacon.invalid');
		if (/(?:^|\/)(?:resource|tasks)$/.test(url.pathname)) {
			const linkedResource = url.searchParams.get('resource') ?? url.searchParams.get('path');
			if (linkedResource) return safeWeaconResourcePath(linkedResource);
		}
	} catch {
		// Malformed URL.
	}
	return null;
}

function weaconResourcePath(path: string): string | null {
	const marker = '/.weacon/';
	const markerIndex = path.indexOf(marker);
	if (markerIndex < 0) return null;
	return safeWeaconResourcePath(path.slice(markerIndex + marker.length));
}

function absoluteDevboxFile(href: string | undefined): { path: string; line?: number } | null {
	if (!href) return null;
	let decoded: string;
	try {
		decoded = decodeURIComponent(href.split(/[?#]/, 1)[0]);
	} catch {
		return null;
	}
	if (!decoded.startsWith('/') || decoded.startsWith('//') || /[\\\0]/.test(decoded)) return null;
	const lineMatch = decoded.match(/^(.+?):(\d+)(?::\d+)?$/);
	return {
		path: lineMatch?.[1] ?? decoded,
		line: lineMatch?.[2] ? Number(lineMatch[2]) : undefined,
	};
}

function chatFileUrlTransform(url: string, key: string): string {
	const localPath = key === 'href' ? /^file:\/\/(?:localhost)?(\/.*)$/i.exec(url)?.[1] : undefined;
	// Keep the path available to the file renderer without exposing a file: URL to the browser.
	return localPath && absoluteDevboxFile(localPath) ? localPath : defaultUrlTransform(url);
}

function worktreeFile(resourcePath: string | null): { taskId: string; filePath: string; line?: number } | null {
	if (!resourcePath) return null;
	const match = resourcePath.match(/^tasks\/([^/]+)\/worktree\/(.+?)(?::(\d+)(?::\d+)?)?$/);
	if (!match) return null;
	return { taskId: match[1], filePath: match[2], line: match[3] ? Number(match[3]) : undefined };
}

function textContent(node: ReactNode): string {
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(textContent).join('');
	if (isValidElement<{ children?: ReactNode }>(node)) return textContent(node.props.children);
	return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
	const [copied, setCopied] = useState(false);
	const code = Children.toArray(children).map(textContent).join('').replace(/\n$/, '');

	async function copyCode() {
		try {
			await navigator.clipboard.writeText(code);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		} catch {
			// Clipboard can be unavailable in an insecure context. Keep the code readable.
		}
	}

	return (
		<div className={styles.codeBlock}>
			<button className={styles.copyButton} type="button" onClick={copyCode} aria-label="复制代码">
				{copied ? '已复制' : '复制'}
			</button>
			<pre>{children}</pre>
		</div>
	);
}

function ChatMarkdownView({ content, semantic, chatId, linkColor = semantic.colorChatLink }: ChatMarkdownProps) {
	const variables = {
		'--chat-md-text': semantic.textPrimary,
		'--chat-md-secondary': semantic.textSecondary,
		'--chat-md-link': linkColor,
		'--chat-md-surface': semantic.bgContainer,
		'--chat-md-code-bg': semantic.bgHover,
		'--chat-md-border': semantic.border,
		'--chat-md-border-secondary': semantic.borderSecondary,
		'--chat-md-code-font': typography.fontFamilyCode,
		'--chat-md-font-xs': `${typography.fontSize.xs}px`,
		'--chat-md-font-sm': `${typography.fontSize.sm}px`,
		'--chat-md-radius-xs': `${radius.xs}px`,
		'--chat-md-radius-sm': `${radius.sm}px`,
		'--chat-md-space-1': `${space[1]}px`,
		'--chat-md-space-2': `${space[2]}px`,
		'--chat-md-space-3': `${space[3]}px`,
		'--chat-md-space-4': `${space[4]}px`,
	} as CSSProperties;

	return (
		<div data-chat-search-text className={styles.markdown} style={variables}>
			<ReactMarkdown
				remarkPlugins={[remarkGfm, remarkBreaks]}
				skipHtml
				urlTransform={chatId ? chatFileUrlTransform : defaultUrlTransform}
				components={{
					pre: CodeBlock,
					a: ({ children, href, node: _node, ...props }) => {
						if (!href) return <span>{children}</span>;
						const resourceChatId = chatId ?? '';
						const relativeFile = resourceChatId ? relativeFileLink(href) : null;
						const relativeUrl = relativeFile ? withBase(`/api/resources/resolve?${new URLSearchParams({ chatId: resourceChatId, href })}`) : null;
						const linkedResource = resourceChatId ? linkedWeaconResource(href) : null;
						const absoluteFile = linkedResource ? null : absoluteDevboxFile(href);
						const homePath = absoluteFile?.path ?? (relativeFile?.path.startsWith('~/.weacon/') ? relativeFile.path : undefined);
						const resourcePath = resourceChatId ? linkedResource ?? (homePath ? weaconResourcePath(homePath) : null) : null;
						const worktreeTarget = worktreeFile(resourcePath);
						const fileLine = absoluteFile?.line ?? relativeFile?.line ?? worktreeTarget?.line;
						const target = worktreeTarget
							? withBase(`/tasks?${new URLSearchParams({
								task: worktreeTarget.taskId,
								chat: resourceChatId,
								resource: `tasks/${worktreeTarget.taskId}/worktree/${worktreeTarget.filePath}${fileLine ? `:${fileLine}` : ''}`,
							}).toString()}`)
							: resourcePath && !absoluteFile
								? withBase(`/resource?chatId=${encodeURIComponent(resourceChatId)}&path=${encodeURIComponent(resourcePath)}`)
							: relativeUrl ?? href;
						return (
							<a
								{...props}
								href={target}
								target={absoluteFile || worktreeTarget ? undefined : '_blank'}
								rel="noopener noreferrer"
								onClick={absoluteFile ? (event) => {
									if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
									if (requestDevboxFile(absoluteFile.path, { ...worktreeTarget, line: fileLine })) event.preventDefault();
								} : worktreeTarget ? (event) => {
									if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
									if (requestWorktreeFile(worktreeTarget.taskId, worktreeTarget.filePath, fileLine)) event.preventDefault();
								} : relativeUrl ? async (event) => {
									if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
									event.preventDefault();
									try {
										const response = await fetch(relativeUrl, { headers: { Accept: 'application/json' } });
										if (!response.ok) throw new Error('文件路径解析失败');
										const file = await response.json() as { taskId: string; filePath: string; line?: number; target: string };
										if (!requestWorktreeFile(file.taskId, file.filePath, file.line)) window.location.assign(file.target);
									} catch {
										window.location.assign(relativeUrl);
									}
								} : undefined}
							>
								{children}
							</a>
						);
					},
					table: ({ children }) => <div className={styles.tableWrap}><table>{children}</table></div>,
					img: ({ alt, src }) => {
						const absoluteFile = absoluteDevboxFile(typeof src === 'string' ? src : undefined);
						if (!absoluteFile || !chatId) return <span data-chat-search-ignore className={styles.imagePlaceholder}>[图片：{alt || '无描述'}]</span>;
						const resourcePath = weaconResourcePath(absoluteFile.path);
						const worktreeTarget = worktreeFile(resourcePath);
						const openFile = () => requestDevboxFile(absoluteFile.path, { ...worktreeTarget, line: absoluteFile.line ?? worktreeTarget?.line });
						const extension = absoluteFile.path.toLowerCase().split('.').pop() ?? '';
						if (!INLINE_IMAGE_EXTENSIONS.has(extension)) {
							return (
								<button
									className={styles.localFileButton}
									type="button"
									onClick={openFile}
								>
									{alt || absoluteFile.path.split('/').at(-1) || '打开文件'}
								</button>
							);
						}
						const previewUrl = withBase(`/api/resources/preview?${new URLSearchParams({
							chatId,
							absolutePath: absoluteFile.path,
							format: 'image',
						})}`);
						return (
							<button
								className={styles.localImageButton}
								type="button"
								onClick={openFile}
							>
								{/* eslint-disable-next-line @next/next/no-img-element */}
								<img className={styles.localImage} src={previewUrl} alt={alt || absoluteFile.path.split('/').at(-1) || '对话图片'} />
							</button>
						);
					},
				}}
			>
				{content}
			</ReactMarkdown>
		</div>
	);
}

export const ChatMarkdown = memo(ChatMarkdownView);
