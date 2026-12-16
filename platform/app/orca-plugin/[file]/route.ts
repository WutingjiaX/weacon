import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { orcaPluginFiles } from '@/module/orca/plugin-files';

// Pre-render the same URLs previously served by public/ into the standalone build.
export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return orcaPluginFiles.map(file => ({ file }));
}

export async function GET(_request: Request, { params: routeParams }: { params: Promise<{ file: string }> }) {
  const params = await routeParams;
  const { file } = params;
  if (!orcaPluginFiles.includes(file)) return new Response(null, { status: 404 });
  const bytes = await readFile(join(process.cwd(), '..', 'orca-plugin', file));
  const type = file.endsWith('.json') ? 'application/json' : file.endsWith('.html') ? 'text/html' : 'text/javascript';
  return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': `${type}; charset=utf-8` } });
}
