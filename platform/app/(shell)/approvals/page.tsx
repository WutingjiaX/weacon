import { Suspense } from 'react';
import ApprovalsView from '../../approvals/ApprovalsView';

export const dynamic = 'force-dynamic';

export default function ApprovalsPage() {
  return <Suspense fallback={null}><ApprovalsView /></Suspense>;
}
