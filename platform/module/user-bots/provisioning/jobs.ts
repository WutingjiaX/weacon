import 'server-only';

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createUserBot, type UserBot } from '../registry';
import { createTeamBot } from '../team-registry';
import { USER_BOT_OPEN_PLATFORM_REQUIREMENTS } from '../open-platform-requirements';
import { CookieJar } from './cookie-jar';

type JobStatus = 'waiting' | 'scanned' | 'provisioning' | 'complete' | 'expired' | 'failed';
type StepStatus = 'wait' | 'process' | 'finish' | 'error';
interface ProvisioningStep { key: string; title: string; status: StepStatus; description?: string }
export interface ProvisioningView { id: string; status: JobStatus; qrValue?: string; message: string; appId?: string; bot?: UserBot; steps: ProvisioningStep[]; warnings: string[] }
interface Job extends ProvisioningView { ownerSsoId: string; actorIds: string[]; teamId: number | null; flowKey: string; token: string; jar: CookieJar; createdAt: number; running: boolean; cancelRequested: boolean; name: string; lastPollSignature?: string }

const jobs = new Map<string, Job>();
const QR_TIMEOUT_MS = 120_000;
const JOB_RETENTION_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
const STEP_DEFINITIONS = [
	['scan', '扫描二维码'], ['confirm', '手机端确认'], ['login', '登录飞书开放平台'], ['create', '创建机器人应用'],
	['configure', '配置权限、事件与回调'], ['publish', '发布完整配置'], ['bind', '校验凭证并绑定平台'],
] as const;

class ConsoleApiError extends Error {
	constructor(message: string, readonly definiteRejection: boolean) { super(message); }
}

function publicView(job: Job): ProvisioningView {
	return { id: job.id, status: job.status, qrValue: job.status === 'waiting' || job.status === 'scanned' ? job.qrValue : undefined, message: job.message, appId: job.appId, bot: job.bot, steps: job.steps, warnings: job.warnings };
}

function addWarning(job: Job, warning: string): void {
	if (!job.warnings.includes(warning)) job.warnings = [...job.warnings, warning];
}

function setStage(job: Job, key: string, description: string): void {
	const activeIndex = job.steps.findIndex((step) => step.key === key);
	job.steps = job.steps.map((step, index) => ({
		...step,
		status: index < activeIndex ? 'finish' : index === activeIndex ? 'process' : 'wait',
		description: index === activeIndex ? description : step.description,
	}));
	job.message = description;
}

function finishStages(job: Job, description: string): void {
	job.steps = job.steps.map((step) => ({ ...step, status: 'finish' }));
	job.message = description;
}

function failActiveStage(job: Job, description: string): void {
	const activeIndex = job.steps.findIndex((step) => step.status === 'process');
	if (activeIndex >= 0) job.steps = job.steps.map((step, index) => index === activeIndex ? { ...step, status: 'error', description } : step);
	job.message = description;
}

function assertFeishuUrl(url: string): void {
	const parsed = new URL(url);
	const allowed = parsed.protocol === 'https:' && (
		parsed.hostname === 'feishu.cn' || parsed.hostname.endsWith('.feishu.cn')
		|| parsed.hostname === 'larkoffice.com' || parsed.hostname.endsWith('.larkoffice.com')
	);
	if (!allowed) throw new Error('飞书返回了不安全的跳转地址');
}

async function request(jar: CookieJar, url: string, init: RequestInit = {}): Promise<Response> {
	let currentUrl = url;
	let currentInit = init;
	let referer: string | undefined;
	for (let redirects = 0; redirects <= 8; redirects++) {
		assertFeishuUrl(currentUrl);
		const headers = new Headers(currentInit.headers);
		headers.set('user-agent', headers.get('user-agent') ?? BROWSER_USER_AGENT);
		if (referer && !headers.has('referer')) headers.set('referer', referer);
		const cookie = jar.header(currentUrl);
		if (cookie) headers.set('cookie', cookie);
		const response = await fetch(currentUrl, {
			...currentInit,
			headers,
			redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		jar.addFromResponse(response, currentUrl);
		const location = response.headers.get('location');
		if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return response;
		referer = currentUrl;
		currentUrl = new URL(location, currentUrl).toString();
		if ([301, 302, 303].includes(response.status) && currentInit.method?.toUpperCase() !== 'GET') currentInit = { method: 'GET', headers: {} };
	}
	throw new Error('飞书登录跳转次数过多');
}

function deviceHeaders(flowKey?: string): Record<string, string> {
	return {
		accept: 'application/json', 'content-type': 'application/json', 'x-app-id': '12', 'x-api-version': '1.0.28', 'x-locale': 'zh-CN', 'x-terminal-type': '2',
		'x-device-info': 'device_id=0;device_name=Chrome;device_os=Mac;device_model=Chrome;lark_version=;channel=Release;package_name=feishu;tt_app_id=1658;is_dpop_support=true;is_iframe=false',
		...(flowKey ? { 'x-flow-key': flowKey } : {}),
	};
}

function findString(value: unknown, keys: string[]): string | undefined {
	if (!value || typeof value !== 'object') return undefined;
	for (const [key, child] of Object.entries(value)) {
		if (keys.includes(key) && typeof child === 'string' && child) return child;
	}
	for (const child of Object.values(value)) {
		const found = findString(child, keys);
		if (found) return found;
	}
}

function findNumber(value: unknown, keys: string[]): number | undefined {
	if (!value || typeof value !== 'object') return undefined;
	for (const [key, child] of Object.entries(value)) if (keys.includes(key) && typeof child === 'number') return child;
	for (const child of Object.values(value)) { const found = findNumber(child, keys); if (found !== undefined) return found; }
}

function pickDirectString(value: unknown, keys: string[]): string | undefined {
	if (!value || typeof value !== 'object') return undefined;
	for (const key of keys) {
		const candidate = (value as Record<string, unknown>)[key];
		if (typeof candidate === 'string' && candidate) return candidate;
	}
}

function findNextStep(value: unknown): string | undefined {
	if (!value || typeof value !== 'object') return undefined;
	for (const [key, child] of Object.entries(value)) {
		if (key === 'next_step' || key === 'nextStep') {
			if (typeof child === 'string') return child;
			const nested = findString(child, ['name', 'type', 'value', 'step', 'next_step', 'nextStep']);
			if (nested) return nested;
		}
	}
	for (const child of Object.values(value)) { const found = findNextStep(child); if (found) return found; }
}

function findLoginUri(value: unknown, allowDirectUrl = false): string | undefined {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
			try { return findLoginUri(JSON.parse(trimmed)); } catch { /* not encoded JSON */ }
		}
		if (!allowDirectUrl) return undefined;
		const match = trimmed.match(/https:\/\/[^\s"'<>]+/);
		if (match) return match[0];
		if (trimmed.startsWith('/')) return new URL(trimmed, 'https://accounts.feishu.cn').toString();
		return undefined;
	}
	if (!value || typeof value !== 'object') return undefined;
	const preferredKeys = ['cross_login_uri', 'crossLoginUri', 'cross_login_uris', 'crossLoginUris', 'local_login_uri', 'localLoginUri', 'redirect_uri', 'redirectUri', 'redirect_url', 'redirectUrl', 'login_uri', 'loginUri', 'login_url', 'loginUrl'];
	for (const [key, child] of Object.entries(value)) {
		if (preferredKeys.includes(key)) {
			const found = findLoginUri(child, true);
			if (found) return found;
		}
	}
	for (const child of Object.values(value)) { const found = findLoginUri(child, allowDirectUrl); if (found) return found; }
}

function collectResponseKeys(value: unknown, prefix = 'root', result: string[] = []): string[] {
	if (!value || typeof value !== 'object' || result.length >= 80) return result;
	for (const [key, child] of Object.entries(value)) {
		const path = `${prefix}.${key}`;
		result.push(path);
		collectResponseKeys(child, path, result);
	}
	return result;
}

function cacheBustUrl(pathname: string): string {
	return `${pathname}?_r${Math.floor(Math.random() * 1_000_000)}=${Date.now()}`;
}

function collectNamedScopeIds(value: unknown, names: Set<string>, result = new Map<string, string | number>()): Map<string, string | number> {
	if (!value || typeof value !== 'object') return result;
	if (Array.isArray(value)) { for (const child of value) collectNamedScopeIds(child, names, result); return result; }
	const record = value as Record<string, unknown>;
	const name = [record.scope, record.scope_name, record.scopeName, record.name, record.key, record.scopeKey].find((item): item is string => typeof item === 'string');
	const id = [record.id, record.scope_id, record.scopeId, record.scopeID].find((item): item is string | number => typeof item === 'string' || typeof item === 'number');
	if (name && id !== undefined && names.has(name) && !result.has(name)) result.set(name, id);
	for (const child of Object.values(record)) collectNamedScopeIds(child, names, result);
	return result;
}

function extractAppId(payload: unknown): string | undefined {
	const keys = ['ClientID', 'clientID', 'clientId', 'appId', 'app_id'];
	return pickDirectString(payload, keys)
		?? pickDirectString((payload as Record<string, unknown> | null)?.data, keys);
}

function extractVersionId(payload: unknown): string | undefined {
	const root = payload as Record<string, unknown> | null;
	const data = root?.data as Record<string, unknown> | null;
	const keys = ['versionId', 'version_id', 'appVersionId', 'id'];
	return pickDirectString(root, keys)
		?? pickDirectString(data, keys)
		?? pickDirectString(data?.appVersion, keys);
}

function extractAssignedObject(html: string, marker: string): Record<string, unknown> | null {
	const markerAt = html.indexOf(marker);
	if (markerAt < 0) return null;
	const start = html.indexOf('{', markerAt);
	if (start < 0) return null;
	let depth = 0; let quoted = false; let quote = ''; let escaped = false;
	for (let index = start; index < html.length; index++) {
		const char = html[index];
		if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === quote) quoted = false; continue; }
		if (char === '"' || char === "'") { quoted = true; quote = char; continue; }
		if (char === '{') depth++;
		if (char === '}' && --depth === 0) { try { return JSON.parse(html.slice(start, index + 1)); } catch { return null; } }
	}
	return null;
}

class ConsoleClient {
	constructor(private readonly job: Job, private readonly origin: string, private readonly csrf: string) {}
	async post(endpoint: string, body: unknown = {}): Promise<Record<string, unknown>> {
		const url = `${this.origin}/developers/v1${endpoint}`;
		const response = await request(this.job.jar, url, { method: 'POST', headers: { accept: 'application/json, text/plain, */*', 'content-type': 'application/json', origin: this.origin, referer: `${this.origin}/app`, 'x-csrf-token': this.csrf }, body: JSON.stringify(body) });
		const json = await response.json().catch(() => ({})) as Record<string, unknown>;
		const businessRejected = typeof json.code === 'number' && json.code !== 0;
		if (!response.ok || businessRejected) {
			const definiteRejection = (response.status >= 400 && response.status < 500) || businessRejected;
			const detail = [typeof json.code === 'number' ? `code=${json.code}` : '', pickDirectString(json, ['msg', 'message'])?.slice(0, 240) ?? ''].filter(Boolean).join(' ');
			throw new ConsoleApiError(`开放平台接口 ${endpoint} 失败（HTTP ${response.status}${detail ? `，${detail}` : ''}）`, definiteRejection);
		}
		return json;
	}
	async uploadIcon(): Promise<string> {
		const bytes = await readFile(path.join(process.cwd(), 'public', 'favicon-512x512.png'));
		const form = new FormData(); form.append('file', new Blob([bytes], { type: 'image/png' }), 'weacon.png'); form.append('uploadType', '4'); form.append('isIsv', 'false'); form.append('scale', JSON.stringify({ width: 512, height: 512 }));
		const url = `${this.origin}/developers/v1/app/upload/image`;
		const response = await request(this.job.jar, url, { method: 'POST', headers: { origin: this.origin, referer: `${this.origin}/app`, 'x-csrf-token': this.csrf }, body: form });
		const json = await response.json().catch(() => ({}));
		const icon = findString(json, ['url']);
		if (!response.ok || !icon) throw new Error('上传机器人图标失败');
		return icon;
	}
}

async function createApplication(job: Job, client: ConsoleClient): Promise<{ appId: string; secret: string }> {
	setStage(job, 'create', '正在上传图标并创建飞书自建应用…');
	const avatar = await client.uploadIcon();
	let created: Record<string, unknown>;
	try {
		created = await client.post('/manifest/upsert_by_template', { appManifestTemplateID: 'developer_console', createAppUserCustomField: { i18n: { zh_cn: { name: job.name, description: 'AI coding assistant powered by Weacon' } }, avatar, primaryLang: 'zh_cn' }, cid: randomUUID(), HTTPHead: {} });
	} catch (error) {
		// A transport/5xx outcome may already have created the app. Never fall back in that case.
		if (!(error instanceof ConsoleApiError) || !error.definiteRejection) throw error;
		created = await client.post('/app/create', { appSceneType: 0, name: job.name, desc: 'AI coding assistant powered by Weacon', avatar, i18n: { zh_cn: { name: job.name, description: 'AI coding assistant powered by Weacon' } }, primaryLang: 'zh_cn' });
	}
	const appId = extractAppId(created);
	if (!appId?.startsWith('cli_')) {
		console.warn('[weacon-bot-provision] create response missing app id', { jobId: job.id, responseKeys: collectResponseKeys(created) });
		throw new Error('应用可能已创建，但开放平台未返回 App ID；请到开放平台确认，勿重复创建');
	}
	job.appId = appId;
	await client.post(`/robot/switch/${appId}`, { clientId: appId, enable: true });
	await client.post(`/event/switch/${appId}`, { clientId: appId, eventMode: USER_BOT_OPEN_PLATFORM_REQUIREMENTS.eventMode });
	const secretBody = await client.post(`/secret/${appId}`);
	const secret = findString(secretBody, ['secret']);
	if (!secret) throw new Error('应用已创建，但未取得 App Secret');
	return { appId, secret };
}

async function configureApplication(job: Job, client: ConsoleClient, appId: string): Promise<void> {
	setStage(job, 'configure', '正在配置机器人权限、消息事件和卡片回调…');
	const catalog = await client.post(`/scope/all/${appId}`);
	const requiredScopes = new Set<string>([...USER_BOT_OPEN_PLATFORM_REQUIREMENTS.requiredTenantScopes, ...USER_BOT_OPEN_PLATFORM_REQUIREMENTS.requiredUserScopes]);
	const optionalScopes = new Set<string>([...USER_BOT_OPEN_PLATFORM_REQUIREMENTS.optionalTenantScopes, ...USER_BOT_OPEN_PLATFORM_REQUIREMENTS.optionalUserScopes]);
	const scopeIds = collectNamedScopeIds(catalog, new Set([...requiredScopes, ...optionalScopes]));
	const missingRequiredScopes = [...requiredScopes].filter((scope) => !scopeIds.has(scope));
	if (missingRequiredScopes.length) throw new Error(`开放平台权限目录缺少平台绑定必需权限：${missingRequiredScopes.join(', ')}`);
	await client.post(`/scope/update/${appId}`, {
		clientId: appId,
		appScopeIDs: USER_BOT_OPEN_PLATFORM_REQUIREMENTS.requiredTenantScopes.map((scope) => scopeIds.get(scope)!),
		userScopeIDs: USER_BOT_OPEN_PLATFORM_REQUIREMENTS.requiredUserScopes.map((scope) => scopeIds.get(scope)!),
		scopeIds: [], operation: 'add', isDeveloperPanel: true,
	});
	const missingOptionalScopes = [...optionalScopes].filter((scope) => !scopeIds.has(scope));
	if (missingOptionalScopes.length) addWarning(job, `当前租户不提供部分群聊增强权限，已跳过：${missingOptionalScopes.join(', ')}`);
	const optionalAppScopeIDs = USER_BOT_OPEN_PLATFORM_REQUIREMENTS.optionalTenantScopes.flatMap((scope) => scopeIds.has(scope) ? [scopeIds.get(scope)!] : []);
	const optionalUserScopeIDs = USER_BOT_OPEN_PLATFORM_REQUIREMENTS.optionalUserScopes.flatMap((scope) => scopeIds.has(scope) ? [scopeIds.get(scope)!] : []);
	if (optionalAppScopeIDs.length || optionalUserScopeIDs.length) {
		try {
			await client.post(`/scope/update/${appId}`, { clientId: appId, appScopeIDs: optionalAppScopeIDs, userScopeIDs: optionalUserScopeIDs, scopeIds: [], operation: 'add', isDeveloperPanel: true });
		} catch (error) {
			addWarning(job, `部分群聊增强权限未能自动开通：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const existingEvents = await client.post(`/event/${appId}`, { needEventDetail: true });
	const wantedEvents = [...USER_BOT_OPEN_PLATFORM_REQUIREMENTS.requiredAppEvents, ...USER_BOT_OPEN_PLATFORM_REQUIREMENTS.optionalAppEvents];
	const missingEvents = wantedEvents.filter((event) => !JSON.stringify(existingEvents).includes(event));
	if (missingEvents.length) {
		try {
			await client.post(`/event/update/${appId}`, { clientId: appId, operation: 'add', events: [], appEvents: missingEvents, userEvents: [], eventMode: USER_BOT_OPEN_PLATFORM_REQUIREMENTS.eventMode });
		} catch (error) {
			addWarning(job, `消息事件批量写入失败，已改为逐项补充：${error instanceof Error ? error.message : String(error)}`);
			for (const event of missingEvents) {
				try {
					await client.post(`/event/update/${appId}`, { clientId: appId, operation: 'add', events: [], appEvents: [event], userEvents: [], eventMode: USER_BOT_OPEN_PLATFORM_REQUIREMENTS.eventMode });
				} catch (eventError) {
					const optional = USER_BOT_OPEN_PLATFORM_REQUIREMENTS.optionalAppEvents.includes(event as typeof USER_BOT_OPEN_PLATFORM_REQUIREMENTS.optionalAppEvents[number]);
					addWarning(job, `${optional ? '可选' : '核心'}事件 ${event} 未能自动订阅：${eventError instanceof Error ? eventError.message : String(eventError)}`);
				}
			}
		}
	}
	try {
		await client.post(`/callback/switch/${appId}`, { clientId: appId, callbackMode: USER_BOT_OPEN_PLATFORM_REQUIREMENTS.callbackMode });
	} catch (error) {
		addWarning(job, `回调长连接切换返回告警，将通过回读确认：${error instanceof Error ? error.message : String(error)}`);
	}
	const existingCallbacks = await client.post(`/callback/${appId}`);
	const wantedCallbacks = [...USER_BOT_OPEN_PLATFORM_REQUIREMENTS.requiredCallbacks, ...USER_BOT_OPEN_PLATFORM_REQUIREMENTS.optionalCallbacks];
	if (!wantedCallbacks.every((callback) => JSON.stringify(existingCallbacks).includes(callback))) {
		try {
			await client.post(`/callback/update/${appId}`, { clientId: appId, operation: 'add', callbacks: wantedCallbacks, callbackMode: USER_BOT_OPEN_PLATFORM_REQUIREMENTS.callbackMode });
		} catch (error) {
			addWarning(job, `卡片回调写入返回告警，将通过回读确认：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const events = await client.post(`/event/${appId}`, { needEventDetail: true });
	const eventJson = JSON.stringify(events);
	if (!USER_BOT_OPEN_PLATFORM_REQUIREMENTS.requiredAppEvents.every((event) => eventJson.includes(event))
		|| !eventJson.includes(`"eventMode":${USER_BOT_OPEN_PLATFORM_REQUIREMENTS.eventMode}`)) throw new Error('核心消息事件或长连接模式回读校验失败');
	const callbacks = await client.post(`/callback/${appId}`);
	const callbackJson = JSON.stringify(callbacks);
	if (!USER_BOT_OPEN_PLATFORM_REQUIREMENTS.requiredCallbacks.every((callback) => callbackJson.includes(callback))
		|| !callbackJson.includes(`"callbackMode":${USER_BOT_OPEN_PLATFORM_REQUIREMENTS.callbackMode}`)) throw new Error('卡片回调或长连接模式回读校验失败');
	// Keep configuration in draft until every critical capability has been read back.
}

async function publishApplication(job: Job, client: ConsoleClient, appId: string, userId: string): Promise<void> {
	setStage(job, 'publish', '配置回读校验通过，正在创建并发布首个完整版本…');
	const version = await client.post(`/app_version/create/${appId}`, { appVersion: '1.0.0', mobileDefaultAbility: 'bot', pcDefaultAbility: 'bot', changeLog: 'Initial Weacon bot release.', visibleSuggest: { departments: [], members: [userId], groups: [], isAll: 0 }, blackVisibleSuggest: { departments: [], members: [], groups: [], isAll: 0 } });
	const versionId = extractVersionId(version);
	if (!versionId) throw new Error('完整版本创建成功但未取得版本 ID，可能已留下未发布草稿，请勿重复创建应用');
	await client.post(`/publish/commit/${appId}/${versionId}`, { clientId: appId });
}

async function bindWithPublishWait(job: Job, appId: string, appSecret: string): Promise<UserBot> {
	const attempts = 40;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return job.teamId == null
				? await createUserBot(job.ownerSsoId, appId, appSecret)
				: await createTeamBot(job.ownerSsoId, job.actorIds, job.teamId, appId, appSecret);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const pending = /审核|review|尚未|未发布|not available|not found|不存在/i.test(message);
			if (!pending || attempt === attempts) throw error;
			setStage(job, 'bind', `版本已提交，正在等待飞书发布生效（${attempt}/${attempts}）…`);
			await new Promise((resolve) => setTimeout(resolve, 3_000));
		}
	}
	throw new Error('等待飞书发布生效超时');
}

function looksLikeLoginPage(response: Response, html: string): boolean {
	const hostname = new URL(response.url).hostname;
	if (hostname === 'accounts.feishu.cn' || hostname === 'accounts.larkoffice.com') return true;
	return /<title>[^<]*(?:登录|login)|accounts\/qrlogin|qrlogin\/init|passport\/web|id=["']login-container/i.test(html);
}

async function provision(job: Job, crossLoginUri?: string): Promise<void> {
	job.status = 'provisioning';
	if (crossLoginUri) {
		setStage(job, 'login', '手机端已确认，正在访问跨端登录地址并收集 Cookie…');
		assertFeishuUrl(crossLoginUri);
		await request(job.jar, crossLoginUri);
	} else {
		setStage(job, 'login', '手机端已确认，飞书未返回跨端地址，正在验证当前登录态…');
	}
	setStage(job, 'login', '正在验证飞书 Web Session…');
	const sessionPage = await request(job.jar, 'https://ask.feishu.cn/');
	const sessionHtml = await sessionPage.text();
	if (!sessionPage.ok || looksLikeLoginPage(sessionPage, sessionHtml)) throw new Error('飞书扫码已完成，但没有拿到可复用的 Web Session，请重新扫码');
	setStage(job, 'login', 'Web Session 已生效，正在获取开放平台身份…');
	const page = await request(job.jar, 'https://open.feishu.cn/app');
	const html = await page.text();
	const csrf = html.match(/(?:window\.)?csrfToken\s*[=:]\s*["']([^"']+)/)?.[1];
	const user = extractAssignedObject(html, 'window.user');
	const userId = pickDirectString(user, ['id', 'userId', 'user_id']);
	const tenantId = pickDirectString(user, ['tenantId', 'tenant_id'])
		?? pickDirectString(user?.tenant, ['id', 'tenantId', 'tenant_id']);
	if (!csrf) throw new Error('开放平台登录态缺少 CSRF Token，请重新扫码');
	if (!userId || !tenantId) {
		console.warn('[weacon-bot-provision] open platform identity fields missing', { jobId: job.id, hasUser: Boolean(user), userKeys: user ? Object.keys(user).slice(0, 40) : [], hasUserId: Boolean(userId), hasTenantId: Boolean(tenantId) });
		throw new Error('无法确认扫码账号及企业身份');
	}
	const origin = new URL(page.url).origin;
	const client = new ConsoleClient(job, origin, csrf);
	const credentials = await createApplication(job, client);
	await configureApplication(job, client, credentials.appId);
	await publishApplication(job, client, credentials.appId, userId);
	setStage(job, 'bind', '完整版本已提交，正在校验凭证并绑定到平台…');
	job.bot = await bindWithPublishWait(job, credentials.appId, credentials.secret);
	job.jar.clear();
	job.status = 'complete'; finishStages(job, '机器人已创建、发布并绑定到平台');
}

export async function startProvisioning(ownerSsoId: string, name: string, options?: { teamId?: number | null; actorIds?: string[] }): Promise<ProvisioningView> {
	const jar = new CookieJar();
	const url = cacheBustUrl('https://accounts.feishu.cn/accounts/qrlogin/init');
	const response = await request(jar, url, { method: 'POST', headers: deviceHeaders(), body: JSON.stringify({ biz_type: null, redirect_uri: 'https://ask.feishu.cn/' }) });
	const body = await response.json() as Record<string, unknown>;
	const token = findString(body, ['token']);
	const flowKey = response.headers.get('x-flow-key');
	if (!response.ok || !token || !flowKey) throw new Error('初始化飞书扫码失败');
	const id = randomUUID();
	const steps: ProvisioningStep[] = STEP_DEFINITIONS.map(([key, title], index) => ({ key, title, status: index === 0 ? 'process' : 'wait', description: index === 0 ? '请使用飞书扫描二维码' : undefined }));
	const job: Job = { id, ownerSsoId, actorIds: options?.actorIds ?? [ownerSsoId], teamId: options?.teamId ?? null, name: name.trim() || 'Weacon AI 助手', status: 'waiting', qrValue: JSON.stringify({ qrlogin: { token } }), message: '请使用飞书扫描二维码', steps, warnings: [], flowKey, token, jar, createdAt: Date.now(), running: false, cancelRequested: false };
	jobs.set(id, job);
	scheduleCleanup(job);
	return publicView(job);
}

function scheduleCleanup(job: Job): void {
	const cleanup = setTimeout(() => {
		if (job.running) { scheduleCleanup(job); return; }
		job.jar.clear(); jobs.delete(job.id);
	}, JOB_RETENTION_MS);
	cleanup.unref?.();
}

export function cancelProvisioning(ownerSsoId: string, id: string): boolean {
	const job = jobs.get(id);
	if (!job || job.ownerSsoId !== ownerSsoId || job.status === 'provisioning') return false;
	if (job.running) { job.cancelRequested = true; return true; }
	job.jar.clear();
	jobs.delete(id);
	return true;
}

export async function pollProvisioning(ownerSsoId: string, id: string): Promise<ProvisioningView> {
	const job = jobs.get(id);
	if (!job || job.ownerSsoId !== ownerSsoId) throw new Error('创建任务不存在或已失效');
	if (['complete', 'failed', 'expired'].includes(job.status) || job.running) return publicView(job);
	if (Date.now() - job.createdAt > QR_TIMEOUT_MS) { job.status = 'expired'; failActiveStage(job, '二维码已过期，请重新创建'); return publicView(job); }
	job.running = true;
	let provisioningStarted = false;
	try {
		const url = cacheBustUrl('https://accounts.feishu.cn/accounts/qrlogin/polling');
		const response = await request(job.jar, url, { method: 'POST', headers: deviceHeaders(job.flowKey), body: JSON.stringify({ biz_type: null }) });
		if (job.cancelRequested) return publicView(job);
		const nextFlowKey = response.headers.get('x-flow-key');
		if (nextFlowKey) job.flowKey = nextFlowKey;
		const body = await response.json() as Record<string, unknown>;
		const status = findNumber(body, ['status']) ?? Number(findString(body, ['status']) ?? 0);
		const nextStep = findNextStep(body);
		const crossLoginUri = findLoginUri(body)
			?? findLoginUri(response.headers.get('location'), true)
			?? findLoginUri(response.headers.get('x-cross-login-uri'), true);
		const signature = JSON.stringify({ status, nextStep: nextStep ?? null, hasCrossLoginUri: Boolean(crossLoginUri) });
		if (signature !== job.lastPollSignature) {
			job.lastPollSignature = signature;
			console.info('[weacon-bot-provision] QR login state changed', { jobId: job.id, status, nextStep: nextStep ?? null, hasCrossLoginUri: Boolean(crossLoginUri), responseKeys: collectResponseKeys(body) });
		}
		if (status === 5) { job.status = 'expired'; failActiveStage(job, '二维码已过期，请重新创建'); }
		else if (nextStep === 'enter_app' || crossLoginUri) {
			provisioningStarted = true;
			job.status = 'provisioning'; setStage(job, 'login', '手机端已确认，正在建立飞书开放平台登录态…');
			void provision(job, crossLoginUri)
				.catch((error) => {
					const message = error instanceof Error ? error.message : String(error);
					console.error('[weacon-bot-provision] provisioning failed', { jobId: job.id, stage: job.steps.find((step) => step.status === 'process')?.key ?? null, message });
					job.jar.clear(); job.status = 'failed'; failActiveStage(job, message);
				})
				.finally(() => { job.running = false; });
		}
		else if (status === 2) { job.status = 'scanned'; setStage(job, 'confirm', '二维码已扫描，请在手机端点击确认'); }
	} finally {
		if (!provisioningStarted) job.running = false;
		if (job.cancelRequested) { job.jar.clear(); jobs.delete(job.id); }
	}
	return publicView(job);
}
