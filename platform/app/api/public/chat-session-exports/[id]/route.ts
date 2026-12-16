import { publicSessionExports } from '@/module/tasks/public-session-export';
import { sessionExportError } from '@/module/tasks/session-export-service.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  if (process.env.WEACON_PUBLIC_SESSION_EXPORTS !== '1') return new Response(null, { status: 404 });
  try { return await publicSessionExports.status(req, params.id); }
  catch (error) { return sessionExportError(error); }
}

export async function DELETE(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  if (process.env.WEACON_PUBLIC_SESSION_EXPORTS !== '1') return new Response(null, { status: 404 });
  try { return await publicSessionExports.cleanup(req, params.id); }
  catch (error) { return sessionExportError(error); }
}
