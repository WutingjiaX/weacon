class OrchestratorRollbackBlocked extends Error {}

async function assertLegacyQueueRollbackReady(query, migrations, protocol, rollbackWithoutMeegoSource = false) {
  if (rollbackWithoutMeegoSource && migrations.some(row => row.version === '085')) {
    await query("SELECT version FROM weacon_schema_migrations WHERE version = '085' FOR UPDATE");
    const manual = await query("SELECT 1 FROM weacon_requirement_meego_links WHERE source_kind = 'manual' LIMIT 1");
    if (manual.length) throw new OrchestratorRollbackBlocked('存在手填 Meego 关联，回退版本必须支持 Webhook 来源过滤');
  }
  // The two branches used protocol 16 for different capabilities. Check both before rollback.
  if (protocol < 17 && migrations.some(row => row.version === '089')) {
    const pending = await query(`SELECT 1 FROM weacon_orchestrator_dispatch_approvals
      WHERE JSON_UNQUOTE(JSON_EXTRACT(input_json, '$.kind')) = 'orca'
        AND status IN ('notifying','pending','approved')
      UNION ALL SELECT 1 FROM weacon_orca_jobs j
        JOIN weacon_orca_receivers r ON r.connector_id = j.connector_id AND r.grant_id = j.grant_id
        WHERE j.finished_at IS NULL AND ((j.status = 'queued' AND j.created_at >= UTC_TIMESTAMP(3) - INTERVAL 24 HOUR)
          OR j.lease_until > UTC_TIMESTAMP(3)) LIMIT 1`);
    if (pending.length) throw new OrchestratorRollbackBlocked('请先处理 Orca 派单和审批后再回退');
  }
  if (protocol < 17 && migrations.some(row => row.version === '083')) {
    // Protocol 15 and the Orca-only variant of 16 cannot handle shared Agent grants.
    const unsupported = protocol >= 15 ? ['shareRevision'] : protocol < 8 ? [] : [
      ...(protocol === 8 ? ['device', 'parentChatId'] : []),
      ...(protocol < 10 ? ['requirementId'] : []), ...(protocol < 11 ? ['workspace'] : []),
      ...(protocol < 12 ? ['approvalDevice'] : []), ...(protocol < 14 ? ['approvalDevice.agentOnly'] : []),
      'agentScope',
    ];
    const filter = (column, prefix) => unsupported.length
      ? `AND JSON_CONTAINS_PATH(${column}, 'one', ${unsupported.map(key => `'${prefix}.${key}'`).join(', ')})` : '';
    const targetedApproval = filter('input_json', '$.grant');
    const targetedDispatch = filter('d.orchestrator_agent_grant', '$');
    const pending = await query(`SELECT 1 FROM weacon_orchestrator_dispatch_approvals
      WHERE agent_config_id IS NOT NULL ${targetedApproval} AND (status = 'approved'
        OR (status IN ('pending','notifying') AND expires_at > CURRENT_TIMESTAMP(3)))
      UNION ALL SELECT 1 FROM weacon_agent_task_dispatches d
        LEFT JOIN weacon_tasks t ON t.task_id = COALESCE(d.task_id, d.bound_task_id)
        LEFT JOIN weacon_chat_message_queue q ON q.message_id = d.first_message_id
        WHERE d.orchestrator_agent_grant IS NOT NULL ${targetedDispatch} AND
          (d.status IN ('selecting','creating','waiting_input') OR
            (d.status = 'initializing' AND (t.task_id IS NULL OR (t.archived_at IS NULL
              AND t.worktree_status <> 'failed' AND t.setup_status <> 'failed')))
            OR q.status IN ('queued','dispatching','dispatch_unknown','running') OR (q.status = 'failed' AND q.completed_at IS NULL))
      LIMIT 1`);
    if (pending.length) throw new OrchestratorRollbackBlocked('请先处理数字员工的 Agent 派单和审批后再回退');
  }
  if (protocol < 5 && migrations.some(row => row.version === '081')) {
    const pending = await query(`SELECT 1 FROM weacon_agent_task_dispatches d
      LEFT JOIN weacon_chat_message_queue q ON q.message_id = d.first_message_id
      WHERE d.source_chat_id IS NOT NULL AND (d.status IN ('selecting','creating','initializing','waiting_input')
        OR q.status IN ('queued','dispatching','dispatch_unknown','running') OR (q.status = 'failed' AND q.completed_at IS NULL))
      UNION ALL SELECT 1 FROM weacon_chat_message_queue
        WHERE JSON_EXTRACT(payload_json, '$.agentWorkspaceDispatch') = TRUE AND status IN ('queued','dispatching','failed') LIMIT 1`);
    if (pending.length) throw new OrchestratorRollbackBlocked('请先处理网页 Agent 的待派发请求再回退');
  }
  if (protocol < 4 && migrations.some(row => row.version === '081')) {
    const bindings = await query('SELECT 1 FROM weacon_agent_configs WHERE bound_workspace IS NOT NULL LIMIT 1');
    if (bindings.length) throw new OrchestratorRollbackBlocked('请先解除 Agent 的工作区绑定再回退');
    const active = await query(`SELECT 1 FROM weacon_agent_task_dispatches d
      JOIN weacon_tasks t ON t.task_id = d.bound_task_id AND t.archived_at IS NULL
      LEFT JOIN weacon_chat_message_queue q ON q.message_id = d.first_message_id
      WHERE d.status IN ('initializing','waiting_input') OR q.status IN ('queued','dispatching','dispatch_unknown','running')
        OR (q.status = 'failed' AND q.completed_at IS NULL) LIMIT 1`);
    if (active.length) throw new OrchestratorRollbackBlocked('请处理绑定工作区中待交付的 Agent 派发后再回退');
  }
  if (protocol < 3 && migrations.some(row => row.version === '081')) {
    const firstTurns = await query(`SELECT 1 FROM weacon_chat_message_queue WHERE JSON_CONTAINS_PATH(payload_json, 'one', '$.agentTaskDispatchId')
      AND (status IN ('queued','dispatching','dispatch_unknown','running') OR (status = 'failed' AND completed_at IS NULL)) LIMIT 1`);
    const creating = await query(`SELECT 1 FROM weacon_agent_task_dispatches d LEFT JOIN weacon_tasks t ON t.task_id = d.task_id
      WHERE d.status IN ('selecting','creating') OR (d.status = 'initializing' AND t.archived_at IS NULL
        AND t.worktree_status <> 'failed' AND t.setup_status <> 'failed') LIMIT 1`);
    if (firstTurns.length || creating.length) throw new OrchestratorRollbackBlocked('请处理未收敛的插件 Agent 派发后再回退');
  }
  if (protocol >= 8 || !migrations.some(row => row.version === '079')) return;
  if (protocol < 2) {
    const configs = await query(
      'SELECT 1 FROM weacon_team_digital_employee_configs WHERE slot = 0 AND orchestrator_revision IS NOT NULL LIMIT 1 FOR UPDATE',
    );
    if (configs.length) throw new OrchestratorRollbackBlocked('移除所有已启用的 Orchestrator 配置后才能回退到旧版队列');
  }
  if (migrations.some(row => row.version === '080')) {
    const approvals = await query(`SELECT 1 FROM weacon_orchestrator_dispatch_approvals
      WHERE status = 'approved' OR (status IN ('pending','notifying') AND expires_at > CURRENT_TIMESTAMP(3)) LIMIT 1`);
    if (approvals.length) throw new OrchestratorRollbackBlocked('请先处理未收敛的 Orchestrator 审批后再回退');
  }
  const pending = await query(
    `SELECT 1 FROM weacon_chat_message_queue
      WHERE JSON_CONTAINS_PATH(payload_json, 'one', '$.orchestratorGrant')
        AND (status IN ('queued', 'dispatching', 'steering', 'dispatch_unknown', 'running')
          OR (status = 'failed' AND completed_at IS NULL))
      LIMIT 1`,
  );
  if (pending.length) throw new OrchestratorRollbackBlocked('请处理未收敛的 Orchestrator 队列项后再回退');
}

export { assertLegacyQueueRollbackReady };
