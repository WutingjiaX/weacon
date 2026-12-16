import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { sanitizeLocalImageMarkdown, buildResponseImageElements } from '../module/lark/response-image-content.ts';

function load(file, modules = {}, globals = {}) {
	const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
	const compiled = ts.transpileModule(source, { compilerOptions: {
		module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
	} }).outputText;
	const exports = {};
	new Function('exports', 'require', ...Object.keys(globals), compiled)(exports, (name) => {
		if (name === 'server-only') return {};
		assert.ok(name in modules, `unexpected import: ${name}`);
		return modules[name];
	}, ...Object.values(globals));
	return exports;
}

const bytes = Buffer.from('image bytes');
const resource = { row: { original_name: '图.png', media_type: 'image/png' }, bytes };

test('local image Markdown becomes placeholders while remote images and surrounding text survive', () => {
	const content = sanitizeLocalImageMarkdown('正文 ![绝对](/tmp/a.png) ![相对](output/a.webp) ![空格](</tmp/my image.jpg>) ![盘符](C:\\tmp\\x.png) ![远程](https://example.com/a.png)');
	assert.match(content, /^正文/);
	for (const label of ['绝对', '相对', '空格', '盘符']) assert.ok(content.includes(`〔本地图片：${label}〕`));
	assert.ok(content.endsWith('![远程](https://example.com/a.png)'));
	assert.doesNotMatch(content, /\/tmp\/|output\/|C:/);
	const elements = buildResponseImageElements([{ imageKey: 'img_a', alt: '字'.repeat(101) }]);
	assert.equal(Array.from(elements[0].alt.content).length, 100);
});

test('shared uploader reads with the chat owner and retries failed uploads up to three times', async () => {
	const reads = [];
	const { uploadResponseImage } = load('module/lark/response-images.ts', {
		'../tasks/resources': { readChatResource: async (...args) => { reads.push(args); return resource; } },
	});
	let attempts = 0;
	const key = await uploadResponseImage({ ownerSsoId: 'chat-owner', chatId: 'chat', resourceId: 'resource',
		upload: async (input) => {
			assert.equal(input, resource);
			if (++attempts < 3) throw new Error('temporary upload error');
			return 'img_uploaded';
		},
	});
	assert.equal(key, 'img_uploaded');
	assert.deepEqual(reads, Array.from({ length: 3 }, () => ['chat-owner', 'chat', 'resource']));
});

test('shared uploader preserves User Bot upload diagnostics and rejects missing image keys', async () => {
	const { uploadResponseImage } = load('module/lark/response-images.ts', {
		'../tasks/resources': { readChatResource: async () => resource },
	});
	let attempts = 0;
	await assert.rejects(uploadResponseImage({ ownerSsoId: 'owner', chatId: 'chat', resourceId: 'image',
		upload: async () => { attempts++; return ''; },
		describeUploadError: (error) => new Error(`User Bot: ${error.message}`),
	}), /User Bot: .*image_key/);
	assert.equal(attempts, 3);
});

test('read failure never reaches either Bot upload API', async () => {
	let reads = 0;
	const { uploadResponseImage } = load('module/lark/response-images.ts', {
		'../tasks/resources': { readChatResource: async () => { reads++; throw new Error('resource not found'); } },
	});
	await assert.rejects(uploadResponseImage({ ownerSsoId: 'owner', chatId: 'chat', resourceId: 'image',
		upload: async () => { assert.fail('upload must not run without authorized resource bytes'); },
	}), /读取 Agent 输出图片失败/);
	assert.equal(reads, 3);
});

test('platform Bot uploads multipart image bytes using its own token, including token refresh', async () => {
	const sends = [];
	let tokens = 0;
	const client = load('module/lark/client.ts', {
		'./config': { getLarkConfig: () => ({ apiBase: 'https://feishu.test', appId: 'platform-app', appSecret: 'platform-secret' }) },
	}, { fetch: async (url, init) => {
		if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
			assert.equal(JSON.parse(init.body).app_id, 'platform-app');
			return new Response(JSON.stringify({ code: 0, tenant_access_token: `platform-token-${++tokens}`, expire: 7200 }));
		}
		assert.equal(url, 'https://feishu.test/im/v1/images');
		const request = new Request(url, init);
		assert.match(request.headers.get('content-type'), /^multipart\/form-data; boundary=/);
		assert.equal(request.headers.get('authorization'), `Bearer platform-token-${tokens}`);
		const data = await request.formData();
		assert.equal(data.get('image_type'), 'message');
		assert.equal(data.get('image').type, 'image/png');
		assert.deepEqual(Buffer.from(await data.get('image').arrayBuffer()), bytes);
		sends.push(init.body);
		return new Response(JSON.stringify(sends.length === 1 ? { code: 99991661 } : { code: 0, data: { image_key: 'img_platform' } }));
	} });
	const { uploadLarkImage } = load('module/lark/images.ts', { './client': client });
	assert.equal(await uploadLarkImage(bytes, '图.png', 'image/png'), 'img_platform');
	assert.equal(tokens, 2);
	assert.equal(sends.length, 2);
});

test('platform Bot rejects a successful response without image_key', async () => {
	const { uploadLarkImage } = load('module/lark/images.ts', {
		'./client': { larkRequest: async () => ({ code: 0, data: {} }) },
	});
	await assert.rejects(uploadLarkImage(bytes, '图.png', 'image/png'), /image_key/);
});

test('platform image preparation shares imports/uploads across recipients and retains partial success', async () => {
	let imports = 0;
	const reads = [], uploads = [];
	const shared = load('module/lark/response-images.ts', {
		'../tasks/resources': { readChatResource: async (...args) => {
			reads.push(args);
			if (args[2] === 'bad') throw new Error('private local path detail');
			return resource;
		} },
	});
	const { prepareChatResponseImages } = load('module/bot/chat-response-images.ts', {
		'../tasks/response-resources': { resolveResponseImageResources: async (input) => {
			imports++;
			assert.equal(input.ownerSsoId, 'owner');
			assert.equal(input.response, '原始回复');
			return { failedCount: 1, resources: [{ resourceId: 'good', fileName: '图.png' }, { resourceId: 'bad', fileName: '失败.png' }] };
		} },
		'../lark/response-images': shared,
		'../lark/images': { uploadLarkImage: async (...args) => { uploads.push(args); return 'img_platform'; } },
	});
	const input = { actionId: 'action', ownerSsoId: 'owner', chatId: 'chat', response: '原始回复' };
	const [owner, follower] = await Promise.all([prepareChatResponseImages(input), prepareChatResponseImages(input)]);
	assert.equal(owner, follower);
	assert.deepEqual(owner.images, [{ imageKey: 'img_platform', alt: '图.png' }]);
	assert.match(owner.imageError, /2 张.*已保留文字回答/);
	assert.doesNotMatch(owner.imageError, /private local path/);
	assert.equal(imports, 1);
	assert.deepEqual(uploads, [[bytes, '图.png', 'image/png']]);
	assert.equal(reads.length, 4);
	await prepareChatResponseImages(input);
	assert.equal(imports, 1);
	await prepareChatResponseImages({ ...input, actionId: 'next-turn' });
	assert.equal(imports, 2);
});
