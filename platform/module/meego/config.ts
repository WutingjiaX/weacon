import 'server-only';

export interface MeegoConfig {
	apiBase: string;
	pluginId: string;
	pluginSecret: string;
	timeoutMs: number;
}

export function getMeegoConfig(): MeegoConfig {
	const apiBase = (process.env.MEEGO_API_BASE ?? 'https://meego.larkoffice.com').replace(/\/$/, '');
	const parsed = new URL(apiBase);
	if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new Error('MEEGO_API_BASE 配置非法');
	}
	const pluginId = process.env.MEEGO_PLUGIN_ID?.trim() ?? '';
	const pluginSecret = process.env.MEEGO_PLUGIN_SECRET?.trim() ?? '';
	if (!pluginId || !pluginSecret) throw new Error('Meego 集成未配置');
	return {
		apiBase,
		pluginId,
		pluginSecret,
		timeoutMs: Math.max(1000, Number(process.env.MEEGO_REQUEST_TIMEOUT_MS ?? 10000) || 10000),
	};
}
