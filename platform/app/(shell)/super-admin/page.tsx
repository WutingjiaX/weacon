import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { SESSION_COOKIE_NAME, isSuperAdmin, parseSession } from '@/module/auth';
import SuperAdminView from '../../super-admin-view';

export const dynamic = 'force-dynamic';

export default async function SuperAdminPage() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity || !isSuperAdmin(identity)) notFound();
  return <SuperAdminView />;
}
