import 'server-only';
import { buildCardMessageRequest } from '../lark/message-request';

interface TenantTokenResponse {
  code?: number;
  msg?: string;
  tenant_access_token?: string;
}

interface ApplicationResponse {
  code?: number;
  msg?: string;
  data?: {
    app?: {
      app_id?: string;
      app_name?: string;
      avatar_url?: string;
      description?: string;
    };
  };
}

interface BatchGetIdResponse {
  code?: number;
  msg?: string;
  data?: { user_list?: Array<{ user_id?: string; email?: string }> };
}

interface SendMessageResponse {
  code?: number;
  msg?: string;
  data?: { message_id?: string };
}

export interface LarkAppMetadata {
  appId: string;
  name: string;
  avatarUrl: string | null;
  description: string;
}

const LARK_METADATA_TIMEOUT_MS = 10_000;

function apiBase(): string {
  return (process.env.LARK_API_BASE?.trim() || 'https://open.feishu.cn/open-apis').replace(/\/+$/, '');
}

async function fetchTenantToken(appId: string, appSecret: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(`${apiBase()}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    cache: 'no-store',
    signal,
  });
  const body = await response.json() as TenantTokenResponse;
  if (!response.ok || body.code !== 0 || !body.tenant_access_token) {
    throw new Error(`飞书应用凭证校验失败：${body.msg || `HTTP ${response.status}`}`);
  }
  return body.tenant_access_token;
}

export async function fetchLarkAppMetadata(appId: string, appSecret: string): Promise<LarkAppMetadata> {
  // Token + application info share one deadline so a slow first request cannot
  // leave a fresh full timeout window for the second request.
  const signal = AbortSignal.timeout(LARK_METADATA_TIMEOUT_MS);
  try {
    const token = await fetchTenantToken(appId, appSecret, signal);

    const appResponse = await fetch(`${apiBase()}/application/v6/applications/me?lang=zh_cn`, {
      headers: { authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal,
    });
    const appBody = await appResponse.json() as ApplicationResponse;
    const app = appBody.data?.app;
    if (!appResponse.ok || appBody.code !== 0 || !app) {
      throw new Error(`获取飞书应用信息失败：${appBody.msg || `HTTP ${appResponse.status}`}`);
    }
    return {
      appId: app.app_id || appId,
      name: app.app_name?.trim() || appId,
      avatarUrl: app.avatar_url?.trim() || null,
      description: app.description?.trim() || '',
    };
  } catch (error) {
    if (signal.aborted) throw new Error('获取飞书应用信息超时，请稍后重试');
    throw error;
  }
}

export async function resolveLarkOpenIdByEmail(appId: string, appSecret: string, email: string): Promise<string> {
  const signal = AbortSignal.timeout(LARK_METADATA_TIMEOUT_MS);
  try {
    const token = await fetchTenantToken(appId, appSecret, signal);
    const response = await fetch(`${apiBase()}/contact/v3/users/batch_get_id?user_id_type=open_id`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ emails: [email.trim().toLowerCase()] }),
      cache: 'no-store',
      signal,
    });
    const body = await response.json() as BatchGetIdResponse;
    const user = body.data?.user_list?.find((item) => item.email?.toLowerCase() === email.trim().toLowerCase())
      ?? body.data?.user_list?.[0];
    if (!response.ok || body.code !== 0 || !user?.user_id) {
      throw new Error(`无法确认 Bot 所有者的飞书身份：${body.msg || `HTTP ${response.status}`}`);
    }
    return user.user_id;
  } catch (error) {
    if (signal.aborted) throw new Error('确认 Bot 所有者飞书身份超时，请稍后重试');
    throw error;
  }
}

export async function sendUserBotCardMessage(input: {
  appId: string;
  appSecret: string;
  receiveId: string;
  receiveIdType: 'open_id' | 'chat_id';
  card: Record<string, unknown>;
  idempotencyKey?: string;
}): Promise<string> {
  const signal = AbortSignal.timeout(LARK_METADATA_TIMEOUT_MS);
  try {
    const token = await fetchTenantToken(input.appId, input.appSecret, signal);
    const request = buildCardMessageRequest(
      input.receiveId,
      input.receiveIdType,
      input.card,
      input.idempotencyKey,
    );
    const response = await fetch(`${apiBase()}/im/v1/messages?${request.query}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(request.body),
      cache: 'no-store',
      signal,
    });
    const body = await response.json() as SendMessageResponse;
    if (!response.ok || body.code !== 0 || !body.data?.message_id) {
      throw new Error(`User Bot 消息卡片发送失败：${body.msg || `HTTP ${response.status}`}`);
    }
    return body.data.message_id;
  } catch (error) {
    if (signal.aborted) throw new Error('User Bot 消息卡片发送超时，请稍后重试');
    throw error;
  }
}
