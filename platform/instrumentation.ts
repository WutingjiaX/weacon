export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startIntegrations } = await import('./module/integrations/runtime');
    await startIntegrations();
    const { startRestartRuntime } = await import('./module/agents/restart');
    startRestartRuntime();
    const { startDeviceUpdateRuntime } = await import('./module/agents/update');
    startDeviceUpdateRuntime();
    const { startScheduledTaskRuntime } = await import('./module/scheduled-tasks/runtime');
    startScheduledTaskRuntime();
    const { startTaskArchiveRuntime } = await import('./module/task-archive/runtime');
    startTaskArchiveRuntime();
    const { startOrchestratorApprovalRuntime } = await import('./module/team-digital-employees/orchestrator-approval-runtime');
    startOrchestratorApprovalRuntime();
    const { startChatMessageQueueRuntime } = await import('./module/tasks/chat-message-queue-runtime');
    startChatMessageQueueRuntime();
    const { startSessionChunkCleanupRuntime } = await import('./module/agents/session-chunk-runtime');
    startSessionChunkCleanupRuntime();
    const { startUserSessionReferenceRuntime } = await import('./module/tasks/user-session-reference-runtime');
    startUserSessionReferenceRuntime();
  }
}
