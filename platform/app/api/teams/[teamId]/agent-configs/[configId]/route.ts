import { teamAgentHttp } from '@/module/agent-configs/http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ teamId: string; configId: string }> };
export const GET = async (request: Request, { params }: Context) => teamAgentHttp(request, await params, 'get');
export const PUT = async (request: Request, { params }: Context) => teamAgentHttp(request, await params, 'update');
export const DELETE = async (request: Request, { params }: Context) => teamAgentHttp(request, await params, 'delete');
