import { agentConfigChatsHttp } from '@/module/agent-configs/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params: routeParams }: { params: Promise<{ agentId: string }> }) {
  const params = await routeParams;
  return agentConfigChatsHttp(params.agentId, undefined, new URL(request.url).searchParams.get('view') === 'activations');
}
