import { getAgentId } from './identity.js';

export interface BotSettingRequest {
  operation: 'provision' | 'poll' | 'cancel' | 'update-config';
  name?: string;
  jobId?: string;
  config?: Record<string, unknown>;
}

function platformEndpoint(weaconUrl: string): string {
  return `${weaconUrl.replace(/\/+$/, '')}/api/agents/bot-setting`;
}

export async function requestBotSetting(
  weaconUrl: string,
  auth: string,
  request: BotSettingRequest,
): Promise<Record<string, unknown>> {
  const response = await fetch(platformEndpoint(weaconUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...request, agentId: getAgentId() }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || body.ok !== true) {
    throw new Error(typeof body.error === 'string' ? body.error : `Weacon Platform returned HTTP ${response.status}`);
  }
  return body;
}

export function parseBotConfig(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('--update-config must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--update-config must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}
