import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { listAccessibleAgents } from '@/module/agents/access';
import { getAgentRelease } from '@/module/super-admin';
import { buildAgentUpdateStatus } from '@/app/lib/agentVersion';
import { getDefaultDevboxAgentId } from '@/module/auth/user-settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/agents — list the dev-machine agents bound to the current user.
// Requires a login session: middleware exempts /api/agents from its cookie gate
// (so machine-to-machine report/action work), so we parse the session here and
// 401 when absent. The browser is always authenticated, so this scopes the
// DevBox page to "my machines".
export async function GET() {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) {
    return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  }
  try {
    const [agents, release, defaultDevboxAgentId] = await Promise.all([
      listAccessibleAgents(identity),
      getAgentRelease().catch(() => null),
      getDefaultDevboxAgentId(identity.ssoId),
    ]);
    return NextResponse.json({
      ok: true,
      agents: agents.map((agent) => ({
        ...agent,
        is_default: agent.access_role === 'owner' && agent.agent_id === defaultDevboxAgentId,
      })),
      agentRelease: release
        ? buildAgentUpdateStatus(release.target_version, agents.filter((agent) => agent.access_role === 'owner'))
        : null,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
