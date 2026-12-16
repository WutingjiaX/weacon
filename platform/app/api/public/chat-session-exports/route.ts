import { publicSessionExports } from '@/module/tasks/public-session-export';
import { sessionExportError } from '@/module/tasks/session-export-service.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  if (process.env.WEACON_PUBLIC_SESSION_EXPORTS !== '1') return new Response(null, { status: 404 });
  try { return await publicSessionExports.lookup(req); }
  catch (error) { return sessionExportError(error); }
}

export async function POST(req: Request) {
  if (process.env.WEACON_PUBLIC_SESSION_EXPORTS !== '1') return new Response(null, { status: 404 });
  try { return await publicSessionExports.prepare(req); }
  catch (error) { return sessionExportError(error); }
}
