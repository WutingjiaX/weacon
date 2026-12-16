import { teamAgentHttp } from '@/module/agent-configs/http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = async (request: Request, { params }: { params: Promise<{ teamId: string }> }) => teamAgentHttp(request, await params, 'import-from-personal');
