import { OrchestratorAccessError } from '@/module/team-digital-employees/orchestrator-access';
import { submitDecision } from '@/module/team-digital-employees/personal-approvals';
import { withApprover } from '../../http';

export async function POST(req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  return withApprover(async owner => {
    const host = req.headers.get('x-forwarded-host')?.split(',')[0].trim() || req.headers.get('host');
    const scheme = req.headers.get('x-forwarded-proto')?.split(',')[0].trim() || new URL(req.url).protocol.slice(0, -1);
    // TLS may terminate before nginx. Only the browser's same-origin signal
    // permits an HTTPS origin when the inner proxy forwarded HTTP.
    const site = req.headers.get('sec-fetch-site');
    const origin = req.headers.get('origin');
    const terminatedTls = site === 'same-origin' && scheme === 'http' && origin === `https://${host}`;
    if (!host || (site && site !== 'same-origin') || (!terminatedTls && origin !== `${scheme}://${host}`)) {
      throw new OrchestratorAccessError('请从当前 Weacon 页面提交审批', 403);
    }
    if (req.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      throw new OrchestratorAccessError('请使用 JSON 提交审批', 400);
    }
    const body = await req.json().catch(() => null);
    if (!body || Object.keys(body).length !== 1 || !['approve', 'reject'].includes(body.decision)) {
      throw new OrchestratorAccessError('仅可提交同意或拒绝', 400);
    }
    return submitDecision(owner, params.id, body.decision);
  });
}
