const prefix = (process.env.DASHBOARD_URL_PREFIX ?? 'weacon-dashboard').trim().replace(/^\/+|\/+$/g, '');
const basePath = prefix ? '/' + prefix : '';

export default {
  poweredByHeader: false,
  skipProxyUrlNormalize: true,
  reactStrictMode: true,
  basePath,
  env: { NEXT_PUBLIC_BASE_PATH: basePath },
  serverExternalPackages: ['mysql2', 'jsonwebtoken'],
  experimental: { externalDir: true, cpus: 2 },
};
