import { approvalCount } from '@/module/team-digital-employees/personal-approvals';
import { withApprover } from '../http';

export const dynamic = 'force-dynamic';

export async function GET() {
  return withApprover(async owner => ({ ok: true, count: await approvalCount(owner) }));
}
