import { listApprovals } from '@/module/team-digital-employees/personal-approvals';
import { withApprover } from './http';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  return withApprover(async owner => ({ ok: true, ...await listApprovals(owner, new URL(req.url).searchParams) }));
}
