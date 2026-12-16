import type { ApprovalDetail } from './approval-types';
import { chatOperationReceipt, chatQueueReceiptStatus, type ChatOperationRequestRow } from '../tasks/chat-operation-requests';

type Progress = Pick<ApprovalDetail, 'dispatch' | 'execution'>;
type Queue = { status: string; dispatched_at: string | null };

function execution(status: unknown): ApprovalDetail['execution'] {
  if (status === 'interrupted') return 'cancelled';
  if (status === 'failed' || status === 'cancelled' || status === 'succeeded' || status === 'running') return status;
}

export function agentProgress(status: string, queue: (Queue & { completed_at: string | null }) | null): Progress {
  // Workspaces can be archived long after the first turn completed. Their current
  // availability cannot overwrite evidence that the original message was consumed.
  if (queue) {
    if (queue.status === 'dispatch_unknown') return { dispatch: 'unknown' };
    if (queue.status === 'cancelled' && !queue.dispatched_at) return { dispatch: 'cancelled' };
    if (queue.status === 'failed' && !queue.completed_at) return { dispatch: 'failed' };
    const outcome = execution(queue.status);
    if (outcome) return { dispatch: 'accepted', execution: outcome };
  }
  if (status === 'failed') return { dispatch: 'failed' };
  if (status === 'queued') return { dispatch: 'queued' };
  if (['initializing', 'selecting', 'creating', 'waiting_input', 'dispatching'].includes(status)) return { dispatch: 'preparing' };
  return { dispatch: 'unknown' };
}

export function chatProgress(op: ChatOperationRequestRow, queue: Queue | null): Progress {
  const { body, statusCode } = chatOperationReceipt(op);
  // Callbacks are authoritative even if the FIFO hasn't settled or was later cleaned up.
  if (op.status === 'accepted' && body.executionStatusSource === 'callback') {
    return { dispatch: 'accepted', execution: execution(body.executionStatus) };
  }
  if (queue) {
    const { accepted, rejected, status, executionStatus } = chatQueueReceiptStatus(op, queue);
    if (accepted) return { dispatch: 'accepted', execution: execution(executionStatus ?? queue.status) };
    if (rejected) return { dispatch: queue.status === 'cancelled' ? 'cancelled' : 'failed' };
    return { dispatch: status === 'queued' ? 'queued' : 'unknown' };
  }
  if (body.status === 'pending') return { dispatch: 'preparing' };
  if (body.status === 'unknown') return { dispatch: 'unknown' };
  if (body.status === 'rejected' && body.queueStatus === 'cancelled') return { dispatch: 'cancelled' };
  if (statusCode >= 400 || body.ok === false) return { dispatch: 'failed' };
  if (body.status === 'queued') return { dispatch: 'queued' };
  return { dispatch: 'accepted', execution: execution(body.executionStatus) };
}
