import { approvalDetail } from '@/module/team-digital-employees/personal-approvals';
import { withApprover } from '../http';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ id: string }> }) {
  const params = await routeParams;
  return withApprover(async owner => ({ ok: true, approval: await approvalDetail(owner, params.id) }));
}
