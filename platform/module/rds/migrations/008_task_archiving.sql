ALTER TABLE `weacon_tasks`
  ADD COLUMN `archived_at` datetime(3) DEFAULT NULL AFTER `setup_error`,
  ADD KEY `idx_tasks_owner_agent_archived` (`owner_sso_id`,`agent_id`,`archived_at`);
