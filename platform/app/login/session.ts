import { withBase } from '../lib/basePath';
import { REAUTH_PARAM } from '../lib/loginReturn';

export async function hasWeaconSession(signal: AbortSignal): Promise<boolean> {
  const response = await fetch(withBase('/api/auth/me'), {
    method: 'HEAD', cache: 'no-store', redirect: 'error', signal,
  });
  return response.status === 204;
}

/** 从受保护的页面恢复登录，保留当前页面的查询参数和锚点。 */
export function recoverWeaconLogin() {
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams({ [REAUTH_PARAM]: '1', return_to: pathname + search + hash });
  window.location.replace(withBase(`/login?${params}`));
}
