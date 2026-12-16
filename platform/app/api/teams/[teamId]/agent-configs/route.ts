import { teamAgentHttp } from '@/module/agent-configs/http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ teamId: string }> };
export const GET = async (request: Request, { params }: Context) => teamAgentHttp(request, await params, 'list');
export const POST = async (request: Request, { params }: Context) => teamAgentHttp(request, await params, 'create');
