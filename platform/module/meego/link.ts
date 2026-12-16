import type { MeegoLink } from './types';

const HOSTS = new Set(['meego.larkoffice.com', 'meego.feishu.cn']);
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const DETAIL_URL_IN_TEXT = /https:\/\/meego\.(?:larkoffice\.com|feishu\.cn)\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/detail\/\d+(?![A-Za-z0-9_\/-])/;

export type MeegoLinkParseResult = { ok: true; link: MeegoLink } | { ok: false; message: string };

export function parseMeegoLinkResult(raw: string): MeegoLinkParseResult {
	let url: URL;
	try { url = new URL(raw.trim()); } catch { return { ok: false, message: '请输入有效的 Meego 工作项链接' }; }
	if (url.protocol !== 'https:' || !HOSTS.has(url.hostname) || url.username || url.password) {
		return { ok: false, message: '仅支持 meego.larkoffice.com 或 meego.feishu.cn 的 HTTPS 链接' };
	}
	const parts = url.pathname.split('/').filter(Boolean);
	if (parts.length !== 4 || parts[2] !== 'detail' || !SEGMENT.test(parts[0]) || !SEGMENT.test(parts[1]) || !/^\d+$/.test(parts[3])) {
		return { ok: false, message: 'Meego 工作项链接格式不正确' };
	}
	return { ok: true, link: {
		url: `${url.origin}/${parts.join('/')}`,
		projectKey: parts[0],
		workItemTypeKey: parts[1],
		workItemId: parts[3],
	} };
}

export function parseMeegoLinkValue(raw: string): MeegoLink | null {
	const result = parseMeegoLinkResult(raw);
	return result.ok ? result.link : null;
}

export function meegoWorkItemIdFromUrl(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	return parseMeegoLinkValue(value)?.workItemId;
}

export function findMeegoLinkInText(value: string | undefined): MeegoLink | null {
	const match = value?.match(DETAIL_URL_IN_TEXT);
	return match ? parseMeegoLinkValue(match[0]) : null;
}
