import 'server-only';
import { timingSafeEqual } from 'node:crypto';

export function rejectWebhook(req: Request, token = process.env.WEACON_WEBHOOK_SECRET) {
  const secret = token?.trim();
  if (!secret || secret.length < 32) return new Response(null, { status: 404 });
  const actual = Buffer.from(req.headers.get('authorization') ?? '');
  const expected = Buffer.from('Bearer ' + secret);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return new Response(null, { status: 401 });
  return null;
}
