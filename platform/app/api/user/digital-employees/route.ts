import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { addDigitalEmployee, DigitalEmployeeInputError, listDigitalEmployees } from '@/module/auth/digital-employees';
import { digitalEmployeesSchemaAvailable, digitalEmployeePrincipalsSchemaAvailable } from '@/module/rds/schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}
export async function GET() {
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const available = await digitalEmployeesSchemaAvailable();
    return NextResponse.json({ ok: true, available, crossBotDelegation: available && await digitalEmployeePrincipalsSchemaAvailable(),
      employees: available ? await listDigitalEmployees(user.ssoId) : [] });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '加载失败' }, { status: 500 });
  }
}
export async function POST(req: Request) {
  const user = await identity();
  if (!user) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body: unknown = await req.json().catch(() => null);
    await addDigitalEmployee(user.ssoId, body && typeof body === 'object' ? (body as Record<string, unknown>).email : null);
    return NextResponse.json({ ok: true, employees: await listDigitalEmployees(user.ssoId) });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : '保存失败' },
      { status: error instanceof DigitalEmployeeInputError ? 400 : 500 });
  }
}
