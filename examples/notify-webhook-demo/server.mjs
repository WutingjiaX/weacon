import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const port = Number(process.argv[2] ?? 4611);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
	throw new Error('端口必须是 1–65535 的整数');
}
const page = await readFile(new URL('./index.html', import.meta.url));
const requests = [];

function json(response, status, body) {
	response.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
	});
	response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
	try {
		const url = new URL(request.url, 'http://localhost');
		if (request.method === 'GET' && ['/', '/devbox/webhook'].includes(url.pathname)) {
			response.writeHead(200, {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'no-store',
			});
			response.end(page);
			return;
		}
		if (request.method === 'GET' && url.pathname === '/devbox/webhook/requests') {
			json(response, 200, { requests });
			return;
		}
		if (url.pathname !== '/devbox/webhook') {
			json(response, 404, { ok: false, error: '接口不存在' });
			return;
		}
		if (request.method !== 'POST') {
			response.setHeader('allow', 'POST');
			json(response, 405, { ok: false, error: '请使用 POST' });
			return;
		}
		if (url.searchParams.getAll('source').length !== 1 || url.searchParams.get('source') !== 'weacon') {
			json(response, 400, { ok: false, error: '固定 query 参数必须为 source=weacon' });
			return;
		}
		if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
			json(response, 415, { ok: false, error: 'Content-Type 必须为 application/json' });
			return;
		}
		const chunks = [];
		let size = 0;
		for await (const chunk of request) {
			size += chunk.length;
			if (size <= 64 * 1024) chunks.push(chunk);
		}
		if (size > 64 * 1024) {
			json(response, 413, { ok: false, error: '请求正文不能超过 64 KiB' });
			return;
		}
		let payload;
		try {
			payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		} catch {
			json(response, 400, { ok: false, error: '请求正文不是有效 JSON' });
			return;
		}
		const value = payload?.form?.value;
		if (typeof value !== 'string' || !value.trim() || value.length > 1000) {
			json(response, 400, { ok: false, error: 'form.value 必须是 1–1000 字符的非空字符串' });
			return;
		}
		const received = { receivedAt: new Date().toISOString(), source: 'weacon', value: value.trim(),
			...(url.searchParams.has('value') ? { queryValue: url.searchParams.get('value') } : {}) };
		requests.unshift(received);
		requests.length = Math.min(requests.length, 20);
		console.log(JSON.stringify(received));
		json(response, 200, { ok: true, received });
	} catch (error) {
		console.error(error.message);
		if (!response.headersSent && !response.destroyed) json(response, 500, { ok: false, error: '服务内部错误' });
	}
});

server.requestTimeout = 10_000;
server.headersTimeout = 10_000;
server.timeout = 10_000;
server.listen(port, '127.0.0.1', () => {
	console.log(`测试页面：http://127.0.0.1:${port}/devbox/webhook`);
	console.log(`POST http://127.0.0.1:${port}/devbox/webhook?source=weacon`);
});
