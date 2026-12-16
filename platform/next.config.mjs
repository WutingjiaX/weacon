import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 全站子路径前缀。URL_PREFIX 默认 'weacon'，规范成 basePath '/weacon' —— 所有
// 页面路由、静态资源、API route 都会自动挂到该前缀下。设为空串则根挂载。
// 客户端 fetch / 跳转拿不到 basePath 自动注入，需读 NEXT_PUBLIC_BASE_PATH 手动拼，
// 所以这里同步 export 给浏览器侧。
function normalizeBasePath(raw) {
  const v = (raw ?? 'weacon').trim().replace(/^\/+|\/+$/g, '');
  return v ? `/${v}` : '';
}

const basePath = normalizeBasePath(process.env.URL_PREFIX);

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  // Keep loopback IP redirects on the same host as the HTTP-only session cookie.
  skipProxyUrlNormalize: true,
  reactStrictMode: true,
  basePath,
  env: {
    // 暴露给客户端代码（app/**）用于拼 fetch / location 的站内绝对路径。
    NEXT_PUBLIC_BASE_PATH: basePath,
  },
  outputFileTracingRoot: path.join(__dirname, '..'),
  serverExternalPackages: ['mysql2', 'jsonwebtoken', 'ws'],
  experimental: {
    externalDir: true,
    cpus: 3,
  },
  webpack: (config) => {
    // Markdown's entity decoder has a DOM-free `worker` export. Keep that
    // condition scoped to the search Worker and all of its dependencies.
    config.experiments = { ...config.experiments, layers: true };
    config.module.rules.push({ test: /chatSearch\.worker\.ts$/, layer: 'chat-search-worker' });
    config.module.rules.push({
      issuerLayer: 'chat-search-worker',
      resolve: { conditionNames: ['worker', '...'] },
    });
    return config;
  },
};

export default nextConfig;
