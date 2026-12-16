import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { createScheduledTask, getSchedulerHealth, listScheduledTasks } from '@/module/scheduled-tasks/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
}

export async function GET() {
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const [schedules, schedulerHealth] = await Promise.all([listScheduledTasks(actor.ssoId), getSchedulerHealth()]);
    return NextResponse.json({ ok: true, schedules, schedulerHealth });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json() as { name?: unknown };
    const name = String(body.name ?? '').trim();
    if (!name || name.length > 255) return NextResponse.json({ ok: false, error: '名称不能为空且最多 255 个字符' }, { status: 400 });
    const schedule = await createScheduledTask(actor.ssoId, name);
    return NextResponse.json({ ok: true, schedule, requestId: randomUUID() });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
