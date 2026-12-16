import { NextResponse } from 'next/server';
import { getAgent } from '@/module/agents/registry';
import { repositoryPathIdentity, resolveRepositoryTemplateRepos } from '@/module/repository-templates';
import {
  currentTeamIdentity,
  invalidTeamIdResponse,
  parseTeamId,
  teamActorIds,
  teamErrorResponse,
  unauthorizedTeamResponse,
} from '@/module/teams/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string; templateId: string }> };

export async function POST(request: Request, { params: routeParams }: Context) {
  const params = await routeParams;
  const identity = await currentTeamIdentity();
  if (!identity) return unauthorizedTeamResponse();
  const teamId = parseTeamId(params.teamId);
  const templateId = parseTeamId(params.templateId);
  if (!teamId || !templateId) return invalidTeamIdResponse();
  try {
    const body = (await request.json()) as { agentId?: unknown; availableRepos?: unknown };
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const availableGitUrls = Array.isArray(body.availableRepos)
      ? body.availableRepos.flatMap((value): string[] => {
          if (!value || typeof value !== 'object') return [];
          const gitUrl = (value as { gitUrl?: unknown }).gitUrl;
          return typeof gitUrl === 'string' && gitUrl.trim() ? [gitUrl.trim()] : [];
        })
      : [];
    if (!agentId) {
      return NextResponse.json({ ok: false, error: 'DevBox ID 非法' }, { status: 400 });
    }
    const agent = await getAgent(agentId);
    if (!agent || agent.owner_sso_id !== identity.ssoId) {
      return NextResponse.json({ ok: false, error: 'DevBox 不存在' }, { status: 404 });
    }
    const resolved = await resolveRepositoryTemplateRepos(
      teamId,
      templateId,
      teamActorIds(identity),
    );
    const available = new Set(availableGitUrls.flatMap((gitUrl) => {
      const identity = repositoryPathIdentity(gitUrl);
      return identity ? [identity] : [];
    }));
    const missingRepos = resolved.repos
      .filter((repo) => {
        const identity = repositoryPathIdentity(repo.gitUrl);
        return !identity || !available.has(identity);
      })
      .map((repo) => ({ name: repo.name, url: repo.gitUrl }));
    return NextResponse.json({
      ok: true,
      repos: resolved.repos.map(({ gitUrl: _gitUrl, ...repo }) => repo),
      missingRepos,
    });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
