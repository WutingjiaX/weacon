import 'server-only';
import { getLarkConfig } from './config';

interface TokenResponse {
	code: number;
	msg?: string;
	tenant_access_token?: string;
	expire?: number;
}

interface LarkResponse {
	code?: number;
	msg?: string;
}

export class LarkApiError extends Error {
	constructor(message: string, readonly code: number | undefined, readonly httpStatus: number) {
		super(message);
		this.name = 'LarkApiError';
	}
}

let tokenCache: { value: string; expiresAt: number } | null = null;
let tokenPromise: Promise<string> | null = null;

async function fetchTenantToken(force = false): Promise<string> {
	const config = getLarkConfig();
	if (!force && tokenCache && tokenCache.expiresAt > Date.now()) return tokenCache.value;
	if (!force && tokenPromise) return tokenPromise;

	const request = (async () => {
		const response = await fetch(`${config.apiBase}/auth/v3/tenant_access_token/internal`, {
			method: 'POST',
			signal: AbortSignal.timeout(5_000),
			headers: { 'content-type': 'application/json; charset=utf-8' },
			body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
		});
		const body = (await response.json()) as TokenResponse;
		if (!response.ok || body.code !== 0 || !body.tenant_access_token) {
			throw new Error(`Lark tenant token failed (${body.code ?? response.status}): ${body.msg ?? response.statusText}`);
		}
		const lifetimeSeconds = Math.max(0, Number(body.expire ?? 7200) - 300);
		tokenCache = {
			value: body.tenant_access_token,
			expiresAt: Date.now() + lifetimeSeconds * 1000,
		};
		return body.tenant_access_token;
	})();

	tokenPromise = request;
	try {
		return await request;
	} finally {
		tokenPromise = null;
	}
}

const TOKEN_ERROR_CODES = new Set([99991661, 99991663, 99991664, 99991668]);

export async function larkRequest<T extends LarkResponse>(
	path: string,
	init: RequestInit,
	retried = false,
): Promise<T> {
	const config = getLarkConfig();
	const token = await fetchTenantToken(retried);
	const response = await fetch(`${config.apiBase}${path}`, {
		...init,
		signal: init.signal ?? AbortSignal.timeout(5_000),
		headers: {
			...(init.body instanceof FormData ? {} : { 'content-type': 'application/json; charset=utf-8' }),
			...init.headers,
			authorization: `Bearer ${token}`,
		},
	});
	const body = (await response.json()) as T;
	const tokenExpired = response.status === 401 || (typeof body.code === 'number' && TOKEN_ERROR_CODES.has(body.code));
	if (tokenExpired && !retried) {
		tokenCache = null;
		return larkRequest<T>(path, init, true);
	}
	if (!response.ok || body.code !== 0) {
		throw new LarkApiError(
			`Lark API failed (${body.code ?? response.status}): ${body.msg ?? response.statusText}`,
			body.code,
			response.status,
		);
	}
	return body;
}

/** Fetch only resources of the user's actual reply, with the same Platform Bot identity as the card. */
export async function larkMessageResource(
	messageId: string, fileKey: string, type: 'image' | 'file', retried = false,
): Promise<Response> {
	const { apiBase } = getLarkConfig();
	const token = await fetchTenantToken(retried);
	const path = `/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${type}`;
	const response = await fetch(apiBase + path, {
		headers: { authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(20_000),
		cache: 'no-store',
		redirect: 'error',
	});
	// Feishu can return API errors as JSON with HTTP 200. Real JSON attachments carry a disposition.
	const apiJson = response.headers.get('content-type')?.includes('application/json')
		&& !response.headers.has('content-disposition');
	if (response.ok && !apiJson) return response;
	const body = await response.json().catch(() => null) as LarkResponse | null;
	if (!retried && (response.status === 401 || TOKEN_ERROR_CODES.has(body?.code ?? 0))) {
		tokenCache = null;
		return larkMessageResource(messageId, fileKey, type, true);
	}
	throw new LarkApiError('Lark message resource unavailable', body?.code, response.status);
}
