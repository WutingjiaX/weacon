const MARKDOWN_IMAGE = /!\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\)/g;

export interface ResponseCardImage {
	imageKey: string;
	alt: string;
}

/** Local paths cannot be resolved by Feishu; render uploaded images separately. */
export function sanitizeLocalImageMarkdown(value: string): string {
	return value.replace(MARKDOWN_IMAGE, (source, alt: string, angleTarget: string | undefined, plainTarget: string | undefined) => {
		const target = (angleTarget ?? plainTarget ?? '').replaceAll('\\ ', ' ').trim();
		if (!target || /^(?:https?:)?\/\//i.test(target)) return source;
		if (!/^file:/i.test(target) && !/^[A-Za-z]:[\\/]/.test(target) && /^[A-Za-z][A-Za-z\d+.-]*:/.test(target)) return source;
		return alt.trim() ? `〔本地图片：${alt.trim()}〕` : '〔本地图片〕';
	});
}

export function buildResponseImageElements(images: ResponseCardImage[]): Record<string, unknown>[] {
	return images.map((image) => ({
		tag: 'img', img_key: image.imageKey,
		alt: { tag: 'plain_text', content: Array.from(image.alt).slice(0, 100).join('') || 'Agent 输出图片' },
		mode: 'fit_horizontal', preview: true,
	}));
}
