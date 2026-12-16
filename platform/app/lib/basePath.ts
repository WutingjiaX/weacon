// 站内绝对路径前缀 helper（客户端用）。
//
// Next 的 basePath 只自动给 <Link> / 静态资源 / 路由加前缀；原生 fetch('/api/..')
// 和 window.location.assign('/..') 不会自动加，需要手动拼。basePath 由
// next.config.mjs 从 URL_PREFIX 读出并通过 NEXT_PUBLIC_BASE_PATH 暴露。

export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

/** 给站内绝对路径拼上 basePath 前缀。传入需以 '/' 开头（如 '/api/agents'）。 */
export function withBase(path: string): string {
  return `${BASE_PATH}${path}`;
}
