import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const format = /^[a-f0-9]{32}:[a-f0-9]{128}$/;
const emailPattern = /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

export async function makeAccount(email, password = randomBytes(24).toString('base64url')) {
  const address = email.trim().toLowerCase();
  if (!emailPattern.test(address) || address.length > 128) throw new Error('Invalid account email');
  if (typeof password !== 'string' || !password || password.length > 256) throw new Error('Invalid password');
  const salt = randomBytes(16).toString('hex');
  const hash = await derive(password, salt, 64);
  return { email: address, password, record: [address, salt, hash.toString('hex')].join(':') };
}

// Operator-provisioned accounts. Never accept identity or role claims from the browser.
export function accounts(raw) {
  const users = new Map();
  for (const entry of (raw || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const email = entry.split(':')[0];
    const hash = entry.slice(email.length + 1);
    if (!emailPattern.test(email) || email.length > 128 || !format.test(hash) || users.has(email)) {
      throw new Error('Malformed or duplicate account');
    }
    users.set(email, hash);
  }
  return users;
}

let pending = 0;
export async function authenticate(raw, body) {
  const users = accounts(raw);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = body?.password;
  if (!users.size || pending >= 6 || !password || typeof password !== 'string' || password.length > 256) return null;
  const [salt, digest] = (users.get(email) ?? users.values().next().value).split(':');
  pending++;
  try {
    const actual = await derive(password, salt, 64);
    if (!timingSafeEqual(actual, Buffer.from(digest, 'hex')) || !users.has(email)) return null;
    return { email, username: email.split('@')[0], ssoId: email };
  } finally {
    pending--;
  }
}

// The two login forms send small JSON objects. Bound the input before parsing,
// including requests sent without a Content-Length.
export async function loginBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    return null;
  } finally { reader.releaseLock(); }
}
