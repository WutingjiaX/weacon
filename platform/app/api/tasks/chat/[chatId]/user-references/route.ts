import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { teamErrorResponse } from '@/module/teams/http';
import { DevboxAccessError } from '@/module/agents/access';
import { listUserSessionReferences, cancelUnusedUserSessionReference } from '@/module/tasks/user-session-reference-store';
import { startUserSessionReferenceRuntime } from '@/module/tasks/user-session-reference-runtime';
import {
  cancelDraftUserSessionReferences, prepareUserSessionReference, publicUserSessionReference,
  userReferenceContext, UserSessionReferenceError,
} from '@/module/tasks/user-session-references';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const identity = async () => {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token ? parseSession(token) : null;
};
function failure(error: unknown) {
  if (error instanceof UserSessionReferenceError || error instanceof DevboxAccessError) {
    return NextResponse.json({ ok: false, error: error.message,
      ...('code' in error ? { code: error.code } : {}) }, { status: error.status });
  }
  return teamErrorResponse(error);
}

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    await userReferenceContext(actor.ssoId, params.chatId);
    const refs = await listUserSessionReferences(params.chatId, actor.ssoId, true);
    // The composer binds one latest revision per person; sent messages keep their own ids.
    const latest = new Map<string, ReturnType<typeof publicUserSessionReference>>();
    for (const ref of refs) latest.set(ref.user_id, publicUserSessionReference(ref));
    startUserSessionReferenceRuntime();
    const pinned = new Set((new URL(req.url).searchParams.get('referenceIds') ?? '').split(',').filter(Boolean));
    const selected = new Map([...latest.values()].map((row) => [row.id, row]));
    for (const ref of refs) if (pinned.has(ref.id)) selected.set(ref.id, publicUserSessionReference(ref));
    const visible = new Set(refs.map((ref) => ref.id));
    const unavailableReferenceIds = [...pinned].filter((id) => !visible.has(id));
    return NextResponse.json({ ok: true, references: [...selected.values()], unavailableReferenceIds });
  } catch (error) { return failure(error); }
}

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const body = await req.json() as { userId?: unknown };
    if (typeof body.userId !== 'string') throw new UserSessionReferenceError('请选择有效用户', 'USER_REFERENCES_INVALID_USER', 400);
    const reference = await prepareUserSessionReference(actor.ssoId, params.chatId, body.userId);
    return NextResponse.json({ ok: true, reference: publicUserSessionReference(reference) }, { status: 202 });
  } catch (error) { return failure(error); }
}

export async function DELETE(req: Request, { params: routeParams }: { params: Promise<{ chatId: string }> }) {
  const params = await routeParams;
  const actor = await identity();
  if (!actor) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    await userReferenceContext(actor.ssoId, params.chatId);
    const query = new URL(req.url).searchParams;
    const referenceId = query.get('referenceId');
    if (referenceId) {
      await cancelUnusedUserSessionReference(referenceId, params.chatId, actor.ssoId);
      startUserSessionReferenceRuntime();
    } else await cancelDraftUserSessionReferences(actor.ssoId, params.chatId, query.get('userId') ?? '');
    return NextResponse.json({ ok: true });
  } catch (error) { return failure(error); }
}
