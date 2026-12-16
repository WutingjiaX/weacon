import { agentConfigChatsHttp } from '@/module/agent-configs/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params: routeParams }: { params: Promise<{ teamId: string; configId: string }> }) {
  const params = await routeParams;
  return agentConfigChatsHttp(params.configId, params.teamId, new URL(request.url).searchParams.get('view') === 'activations');
}
