import { checkPluginConfig } from '../module/integrations/plugins.mjs';
import { accounts } from '../../shared/accounts.mjs';

export function configureServer(env, basePath, sourceVersion) {
  const port = Number(env.WEACON_PORT || 4600);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid WEACON_PORT');
  const host = env.WEACON_BIND_HOST || '127.0.0.1';
  const endpoint = new URL(env.WEACON_PUBLIC_URL || 'http://127.0.0.1:' + port + basePath);
  if (endpoint.password || endpoint.username || endpoint.search || endpoint.hash ||
      endpoint.pathname.replace(/\/+$/, '') !== basePath) {
    throw new Error('WEACON_PUBLIC_URL must point at the built base path ' + (basePath || '/'));
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) {
    throw new Error('Set an HTTPS URL for remote access');
  }
  for (const key of ['WEACON_SESSION_SECRET', 'WEACON_AGENT_WS_GATEWAY_SECRET']) {
    if ((env[key] || '').trim().length < 32) throw new Error(key + ' must contain at least 32 characters');
  }
  if (env.WEACON_SESSION_SECRET.trim() === env.WEACON_AGENT_WS_GATEWAY_SECRET.trim()) {
    throw new Error('Use separate secrets for web sessions and the agent gateway');
  }
  const oidc = ['ISSUER', 'CLIENT_ID', 'CLIENT_SECRET', 'EMAILS'].map(k => env['WEACON_OIDC_' + k]?.trim());
  if (oidc.some(Boolean) && (!oidc.every(Boolean) || !oidc[0].startsWith('https://') || endpoint.protocol !== 'https:')) {
    throw new Error('OIDC requires HTTPS, an issuer, client ID and secret, and an email allowlist');
  }
  if (oidc.every(Boolean)) {
    const issuer = new URL(oidc[0]);
    if (issuer.username || issuer.password || issuer.search || issuer.hash ||
        !oidc[3].split(',').every(email => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim()))) {
      throw new Error('Invalid OIDC issuer or email allowlist');
    }
  }
  if (env.WEACON_DESKTOP_URL && (endpoint.protocol !== 'https:' ||
      env.WEACON_DESKTOP_URL.replace(/\/+$/, '') !== endpoint.origin + basePath)) {
    throw new Error('WEACON_DESKTOP_URL must be the HTTPS public URL');
  }
  if (!accounts(env.WEACON_ACCOUNTS).size && !oidc.every(Boolean)) throw new Error('No login configured');
  const integrations = checkPluginConfig(env);
  if (env.WEACON_DATABASE_MODE && env.WEACON_DATABASE_MODE !== 'local') throw new Error('Requires a dedicated MySQL database');
  env.WEACON_DATABASE_MODE = 'local';
  const loopback = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  const internalHost = (loopback.includes(':') ? '[' + loopback + ']' : loopback) + ':' + port;
  env.WEACON_PUBLIC_URL = endpoint.origin + basePath;
  env.URL_PREFIX = basePath;
  env.WEACON_AGENT_VERSION = sourceVersion;
  env.WEACON_EMBED_GATEWAYS = '1';
  env.WEACON_AGENT_WS_ENABLED = '1';
  env.WEACON_AGENT_WS_PLATFORM_URL = 'http://' + internalHost + basePath;
  env.WEACON_SCHEDULER_ENABLED ??= '1';
  env.WEACON_USER_BOT_GATEWAY_ENABLED ??= '0';
  env.WEACON_LARK_CARD_WORKER_ENABLED ??= '0';
  return { host, port, endpoint, internalHost, basePath, integrations };
}

export function trustedRequest(request, config) {
  const { endpoint, internalHost, basePath } = config;
  const { host, origin } = request.headers;
  const internal = host === internalHost && !origin && request.method === 'POST' &&
    [basePath + '/api/agents/ws-gateway', basePath + '/api/agents/ws-callback'].includes(request.url);
  if (!internal && host !== endpoint.host) return false;
  if (!request.url?.startsWith('/') || request.url.startsWith('//')) return false;
  if (origin && (request.method !== 'GET' || request.headers.upgrade) && origin !== endpoint.origin) return false;
  delete request.headers['x-middleware-subrequest'];
  delete request.headers.forwarded;
  request.headers['x-forwarded-host'] = endpoint.host;
  request.headers['x-forwarded-proto'] = endpoint.protocol.slice(0, -1);
  request.headers['x-forwarded-port'] = endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80');
  request.headers['x-forwarded-for'] = request.socket.remoteAddress;
  return true;
}
