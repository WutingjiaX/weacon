import 'server-only';

interface StoredCookie {
	name: string;
	value: string;
	domain: string;
	path: string;
	secure: boolean;
	expiresAt?: number;
}

function splitSetCookie(header: string): string[] {
	return header.split(/,(?=\s*[^;,=\s]+=[^;,]*)/g);
}

export class CookieJar {
	private readonly cookies = new Map<string, StoredCookie>();

	addFromResponse(response: Response, requestUrl: string): void {
		const headers = response.headers as Headers & { getSetCookie?: () => string[] };
		const values = headers.getSetCookie?.() ?? splitSetCookie(response.headers.get('set-cookie') ?? '');
		for (const value of values) this.add(value, requestUrl);
	}

	header(url: string): string {
		const target = new URL(url);
		const now = Date.now();
		return [...this.cookies.values()]
			.filter((cookie) => {
				if (cookie.expiresAt && cookie.expiresAt <= now) return false;
				if (cookie.secure && target.protocol !== 'https:') return false;
				if (!(target.hostname === cookie.domain || target.hostname.endsWith(`.${cookie.domain}`))) return false;
				return target.pathname === cookie.path || target.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`);
			})
			.sort((a, b) => b.path.length - a.path.length)
			.map((cookie) => `${cookie.name}=${cookie.value}`)
			.join('; ');
	}

	clear(): void {
		this.cookies.clear();
	}

	private add(raw: string, requestUrl: string): void {
		if (!raw) return;
		const parts = raw.split(';').map((part) => part.trim());
		const separator = parts[0]?.indexOf('=') ?? -1;
		if (separator <= 0) return;
		const request = new URL(requestUrl);
		const cookie: StoredCookie = {
			name: parts[0].slice(0, separator),
			value: parts[0].slice(separator + 1),
			domain: request.hostname,
			path: '/',
			secure: false,
		};
		for (const attribute of parts.slice(1)) {
			const [rawName, ...rawValue] = attribute.split('=');
			const name = rawName.toLowerCase();
			const value = rawValue.join('=');
			if (name === 'domain') {
				const domain = value.replace(/^\./, '').toLowerCase();
				if (request.hostname === domain || request.hostname.endsWith(`.${domain}`)) cookie.domain = domain;
			}
			else if (name === 'path') cookie.path = value || '/';
			else if (name === 'secure') cookie.secure = true;
			else if (name === 'max-age') cookie.expiresAt = Date.now() + Number(value) * 1000;
			else if (name === 'expires') cookie.expiresAt = Date.parse(value);
		}
		const key = `${cookie.domain}\t${cookie.path}\t${cookie.name}`;
		if (!cookie.value || (cookie.expiresAt && cookie.expiresAt <= Date.now())) this.cookies.delete(key);
		else this.cookies.set(key, cookie);
	}
}
