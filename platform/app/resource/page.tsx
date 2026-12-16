'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { Spin, Typography } from 'antd';
import { useSearchParams } from 'next/navigation';
import type { CSSProperties } from 'react';
import { ChatMarkdown } from '../components/ChatMarkdown';
import { withBase } from '../lib/basePath';
import { recoverWeaconLogin } from '../login/session';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import styles from './resource-preview.module.css';

interface ResourceResponse {
	ok?: boolean;
	path?: string;
	content?: string;
	size?: number;
	truncated?: boolean;
	error?: string;
	mimeType?: string;
}

const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const PDF_EXTENSION = /\.pdf$/i;

function ResourcePreviewContent() {
	const params = useSearchParams();
	const chatId = params.get('chatId') ?? '';
	const path = params.get('path') ?? '';
	const { mode } = useTheme();
	const semantic = getSemantic(mode);
	const [resource, setResource] = useState<ResourceResponse | null>(null);
	const isImage = IMAGE_EXTENSIONS.test(path);
	const isPdf = PDF_EXTENSION.test(path);
	const binaryUrl = withBase(`/api/resources/preview?${new URLSearchParams({ chatId, path, format: 'binary' })}`);
	const [binaryReady, setBinaryReady] = useState(false);

	useEffect(() => {
		const controller = new AbortController();
		const binary = isImage || isPdf;
		const query = new URLSearchParams({ chatId, path, ...(binary ? { format: 'binary', metadata: '1' } : {}) });
		setResource(null);
		setBinaryReady(false);
		fetch(withBase(`/api/resources/preview?${query}`), { signal: controller.signal })
			.then(async (response) => {
				if (controller.signal.aborted) return;
				if (response.status === 401) {
					recoverWeaconLogin();
					return;
				}
				const body = await response.json() as ResourceResponse;
				if (!response.ok || body.ok !== true) throw new Error(body.error || '资源加载失败');
				setResource(body);
				if (binary) setBinaryReady(true);
			})
			.catch((error: unknown) => {
				if (!controller.signal.aborted) setResource({ ok: false, error: error instanceof Error ? error.message : String(error) });
			});
		return () => controller.abort();
	}, [chatId, isImage, isPdf, path]);

	const variables = useMemo(() => ({
		'--resource-border': semantic.border,
		'--resource-shadow': semantic.shadowSm,
		'--resource-code-font': typography.fontFamilyCode,
		'--resource-radius': `${radius.lg}px`,
		'--resource-space-3': `${space[3]}px`,
		'--resource-space-4': `${space[4]}px`,
		'--resource-space-6': `${space[6]}px`,
		'--resource-space-9': `${space[9]}px`,
		background: semantic.bgBase,
		color: semantic.textPrimary,
	}) as CSSProperties, [semantic]);

	if (!resource) return <main className={styles.state} style={variables}><Spin /></main>;
	if (!resource.ok) {
		return <main className={styles.state} style={variables}><Typography.Text type="danger">{resource.error || '资源加载失败'}</Typography.Text></main>;
	}
	if (isImage && binaryReady) {
		return (
			<main className={styles.page} style={variables}>
				<article className={styles.preview}>
					<div className={styles.path} style={{ color: semantic.textSecondary }}>~/.weacon/{path}</div>
					<div className={styles.content} style={{ background: semantic.bgContainer }}>
						<img className={styles.image} src={binaryUrl} alt={path.split('/').at(-1) || '资源图片'} />
					</div>
				</article>
			</main>
		);
	}
	if (isPdf && binaryReady) {
		return (
			<main className={styles.page} style={variables}>
				<article className={styles.preview}>
					<div className={styles.path} style={{ color: semantic.textSecondary }}>~/.weacon/{path}</div>
					<iframe className={styles.pdf} src={binaryUrl} title={path.split('/').at(-1) || 'PDF 资源'} />
				</article>
			</main>
		);
	}
	if (resource.content == null) {
		return <main className={styles.state} style={variables}><Typography.Text type="danger">{resource.error || '资源加载失败'}</Typography.Text></main>;
	}

	const isMarkdown = resource.path?.toLowerCase().endsWith('.md') ?? false;
	return (
		<main className={styles.page} style={variables}>
			<article className={styles.preview}>
				<div className={styles.path} style={{ color: semantic.textSecondary }}>~/.weacon/{resource.path}</div>
				<div className={styles.content} style={{ background: semantic.bgContainer }}>
					{isMarkdown
						? <ChatMarkdown content={resource.content} semantic={semantic} chatId={chatId} linkColor={semantic.colorLink} />
						: <pre className={styles.plainText}>{resource.content}</pre>}
				</div>
				{resource.truncated ? <Typography.Text type="secondary">文件内容超过预览上限，已截断。</Typography.Text> : null}
			</article>
		</main>
	);
}

export default function ResourcePreviewPage() {
	return (
		<Suspense fallback={<main className={styles.state}><Spin /></main>}>
			<ResourcePreviewContent />
		</Suspense>
	);
}
