import { oidcEnabled } from '@/module/auth/providers';

export const dynamic = 'force-dynamic';
export function GET() {
  return Response.json({ local: Boolean(process.env.WEACON_ACCOUNTS), oidc: oidcEnabled() });
}
