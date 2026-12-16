import 'server-only';
import jwt from 'jsonwebtoken';
import { SESSION_TTL_SECONDS, sessionSigningSecret } from './config';

/** session JWT 承载的最小用户标识。 */
export interface SessionIdentity {
  ssoId: string;
  username: string;
  email: string;
}

/** 用 HS256 自签一个 web session JWT。 */
export function signSession(id: SessionIdentity, sessionId?: string): string {
  const secret = sessionSigningSecret();
  if (!secret) throw new Error('Weacon 会话签名未配置');
  return jwt.sign(
    {
      iss: 'weacon',
      sub: id.ssoId,
      user: id.username,
      email: id.email,
    },
    secret,
    { algorithm: 'HS256', expiresIn: SESSION_TTL_SECONDS, ...(sessionId ? { jwtid: sessionId } : {}) },
  );
}

/** 验证并解析 web session JWT，返回承载的用户标识；无效返回 null。 */
export function parseSession(token: string, desktopOnly = false): SessionIdentity | null {
  const secret = sessionSigningSecret();
  if (!secret) return null;
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: 'weacon' });
    if (typeof decoded === 'string') return null;
    if (desktopOnly && (typeof decoded.jti !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(decoded.jti))) return null;
    const sub = typeof decoded.sub === 'string' ? decoded.sub : '';
    if (!sub) return null;
    return {
      ssoId: sub,
      username: typeof decoded.user === 'string' ? decoded.user : '',
      email: typeof decoded.email === 'string' ? decoded.email : '',
    };
  } catch {
    return null;
  }
}
