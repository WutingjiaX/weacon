// Pure configuration shared by the HTTP gateway, workers, and signed-in UI.
// Only return flags. Never expose operator configuration to a browser.
export function plugins(env = process.env) {
  const ready = (...keys) => keys.every(key => Boolean(env[key]?.trim()));
  const secret = key => (env[key]?.trim().length ?? 0) >= 32;
  const lark = ready('LARK_APP_ID', 'LARK_APP_SECRET');
  return {
    lark,
    cards: lark && env.WEACON_LARK_CARD_WORKER_ENABLED === '1' && ready('LARK_VERIFICATION_TOKEN', 'LARK_ENCRYPT_KEY'),
    bots: env.WEACON_USER_BOT_GATEWAY_ENABLED === '1' && secret('WEACON_BOT_CREDENTIAL_KEY'),
    orca: env.WEACON_ORCA_ENABLED === '1',
    webhooks: secret('WEACON_WEBHOOK_SECRET'),
    meego: secret('WEACON_MEEGO_WEBHOOK_SECRET'),
    sessionExports: env.WEACON_PUBLIC_SESSION_EXPORTS === '1',
    oidc: ready('WEACON_OIDC_ISSUER', 'WEACON_OIDC_CLIENT_ID', 'WEACON_OIDC_CLIENT_SECRET', 'WEACON_OIDC_EMAILS'),
  };
}

export function checkPluginConfig(env) {
  const enabled = plugins(env);
  if (env.WEACON_USER_BOT_GATEWAY_ENABLED === '1' && !enabled.bots) {
    throw new Error('User bots require a dedicated WEACON_BOT_CREDENTIAL_KEY of at least 32 characters');
  }
  if (enabled.bots && [env.WEACON_SESSION_SECRET, env.WEACON_AGENT_WS_GATEWAY_SECRET].some(
    key => key?.trim() === env.WEACON_BOT_CREDENTIAL_KEY.trim())) throw new Error('Use a separate bot encryption key');
  if (env.WEACON_LARK_CARD_WORKER_ENABLED === '1' && !enabled.cards) {
    throw new Error('Lark cards require LARK_APP_ID, LARK_APP_SECRET, LARK_VERIFICATION_TOKEN and LARK_ENCRYPT_KEY');
  }
  for (const key of ['WEACON_WEBHOOK_SECRET', 'WEACON_MEEGO_WEBHOOK_SECRET']) {
    if (env[key] && env[key].trim().length < 32) throw new Error(key + ' requires at least 32 characters');
  }
  if (enabled.webhooks && env.WEACON_WEBHOOK_SECRET.trim() === env.WEACON_MEEGO_WEBHOOK_SECRET?.trim()) {
    throw new Error('Use separate webhook secrets');
  }
  return enabled;
}

// Path is relative to the configured Next.js base path.
export function pluginForPath(path) {
  if (/^\/(?:api\/orca|orca-connectors|orca-plugin|api\/teams\/[^/]+\/orca-connectors)(?:\/|$)/.test(path)) return 'orca';
  if (/^\/(?:bots|team-bots|api\/user-bot|api\/user\/bots|api\/teams\/[^/]+\/bots)(?:\/|$)/.test(path)) return 'bots';
  if (/^\/api\/lark\/card-callback\/?$/.test(path)) return 'cards';
  if (/^\/api\/webhook(?:\/|$)/.test(path)) return 'webhooks';
  if (/^\/meego-webhook\/?$/.test(path)) return 'meego';
  if (/^\/api\/public\/chat-session-exports(?:\/|$)/.test(path)) return 'sessionExports';
  if (/^\/api\/auth\/oidc(?:\/|$)/.test(path)) return 'oidc';
  return null;
}
