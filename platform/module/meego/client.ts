import 'server-only';

import { getMeegoConfig } from './config';
import { MeegoError } from './errors';

interface TokenCache { value: string; expiresAt: number }
let tokenCache: TokenCache | null = null;
let tokenFlight: Promise<string> | null = null;

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

async function fetchJson(path: string, init: RequestInit): Promise<Record<string, unknown>> {
	const config = getMeegoConfig();
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
	try {
		const response = await fetch(`${config.apiBase}${path}`, { ...init, signal: controller.signal, cache: 'no-store' });
		const payload = object(await response.json().catch(() => ({})));
		const code = Number(payload.err_code ?? payload.code ?? 0);
		if (!response.ok || code !== 0) {
			const upstreamMessage = String(payload.err_msg ?? payload.msg ?? payload.message ?? '').trim();
			throw new MeegoError(upstreamMessage || `Meego 请求失败（${response.status}）`, response.status === 429 ? 429 : 502,
				response.status === 429 ? 'MEEGO_RATE_LIMITED' : 'MEEGO_UPSTREAM_ERROR');
		}
		return payload;
	} catch (error) {
		if (error instanceof MeegoError) throw error;
		if (error instanceof Error && error.name === 'AbortError') throw new MeegoError('Meego 请求超时', 504, 'MEEGO_UPSTREAM_TIMEOUT');
		throw new MeegoError(error instanceof Error ? error.message : 'Meego 请求失败');
	} finally {
		clearTimeout(timeout);
	}
}

async function refreshToken(): Promise<string> {
	const config = getMeegoConfig();
	const payload = await fetchJson('/open_api/authen/plugin_token', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ plugin_id: config.pluginId, plugin_secret: config.pluginSecret }),
	});
	const data = object(payload.data);
	const value = String(data.plugin_access_token ?? data.token ?? payload.plugin_access_token ?? payload.token ?? '');
	if (!value) throw new MeegoError('Meego 未返回访问凭证', 502, 'MEEGO_PLUGIN_AUTH_FAILED');
	const expiresIn = Number(data.expire_time ?? data.expires_in ?? payload.expire_time ?? 7200);
	tokenCache = { value, expiresAt: Date.now() + Math.max(60, expiresIn - 300) * 1000 };
	return value;
}

async function pluginToken(): Promise<string> {
	if (tokenCache && tokenCache.expiresAt > Date.now()) return tokenCache.value;
	tokenFlight ??= refreshToken().finally(() => { tokenFlight = null; });
	return tokenFlight;
}

export async function meegoRequest(path: string, body: unknown, userKey?: string): Promise<Record<string, unknown>> {
	const token = await pluginToken();
	return fetchJson(path, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			'X-Plugin-Token': token,
			...(userKey ? { 'X-User-Key': userKey } : {}),
		},
		body: JSON.stringify(body),
	});
}
