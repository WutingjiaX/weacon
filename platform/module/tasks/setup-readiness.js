/**
 * @typedef {{
 *   setup_blocking?: number | boolean;
 *   setup_status?: string;
 *   setup_error?: string | null;
 * }} SetupTask
 */

/**
 * Return the owner-facing reason that a blocking setup cannot start its first
 * chat turn. A null result means the task is conversationally ready.
 *
 * @param {SetupTask} task
 */
export function blockingSetupFailure(task) {
  if (!task.setup_blocking) return null;
  if (
    task.setup_status === 'blocking_succeeded'
    || task.setup_status === 'succeeded'
    || task.setup_status === 'warning'
  ) return null;
  const failed = task.setup_status === 'failed';
  return {
    code: failed ? 'TASK_SETUP_FAILED' : 'TASK_SETUP_PENDING',
    error: failed
      ? task.setup_error || '任务的阻塞初始化失败，请处理后重试'
      : '任务的阻塞初始化尚未完成，请稍后重试',
    setupStatus: task.setup_status,
  };
}
