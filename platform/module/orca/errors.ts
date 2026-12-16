import { TeamError } from '../teams/errors';

export class OrcaError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function orcaErrorResponse(error: unknown) {
  if (error instanceof OrcaError || error instanceof TeamError) {
    return Response.json({ ok: false, error: error.message }, { status: error.status });
  }
  // SQL exceptions may contain credentials or submitted device metadata.
  return Response.json({ ok: false, error: 'Orca 连接服务暂不可用' }, { status: 503 });
}
