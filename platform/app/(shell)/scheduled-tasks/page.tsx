import { Suspense } from 'react';
import ScheduledTasksView from '../../scheduled-tasks-view';

export const dynamic = 'force-dynamic';

export default function ScheduledTasksPage() {
  return <Suspense fallback={null}><ScheduledTasksView /></Suspense>;
}
