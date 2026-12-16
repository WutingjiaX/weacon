import type { Client } from '@larksuiteoapi/node-sdk';

export function createSelfBotGuard(client: Pick<Client, 'request'>, appId: string) {
  let ownOpenId: Promise<string> | undefined;
  return async (sender: { appId: string | null; openBotId: string | null }, eventSenderId: string): Promise<boolean> => {
    if (sender.appId === appId) return true;
    ownOpenId ??= client.request({ url: '/open-apis/bot/v3/info', method: 'GET' })
      .then((response: { code?: number; bot?: { open_id?: string } }) => {
        const openId = response.bot?.open_id?.trim();
        if ((response.code != null && response.code !== 0) || !openId) throw new Error('无法确认当前 Bot 的 open ID');
        return openId;
      }).catch((error: unknown) => { ownOpenId = undefined; throw error; });
    const openId = await ownOpenId;
    return sender.openBotId === openId || eventSenderId === openId;
  };
}

type ReplySender = {
  sender_kind?: string | null;
  sender_app_id?: string | null;
  sender_open_bot_id?: string | null;
  sender_open_id?: string | null;
};

/** Applied at the final delivery boundary, including retries and fallback cards. */
export function guardBotReplyCard(card: Record<string, unknown>, sender: ReplySender): Record<string, unknown> {
  if (sender.sender_kind !== 'app') return card;
  const blocked = new Set([sender.sender_app_id, sender.sender_open_bot_id, sender.sender_open_id].filter(Boolean));
  // Without the source's open ID, an app ID alone cannot exclude its native mentions.
  const unknownOpenId = !sender.sender_open_bot_id && !sender.sender_open_id?.startsWith('ou_');
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return value.replace(/<at\b([^>]*?)(?:\/\s*>|>([\s\S]*?)<\/at\s*>)/gi,
      (original, attributes: string, label: string | undefined) => {
        const id = /\b(?:id|user_id|open_id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>'"]+))/i.exec(attributes);
        const target = id?.[1] ?? id?.[2] ?? id?.[3];
        return unknownOpenId || !target || blocked.has(target) ? (label || 'Bot').replace(/[<>]/g, '') : original;
      });
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]));
    return value;
  };
  return clean(card) as Record<string, unknown>;
}
