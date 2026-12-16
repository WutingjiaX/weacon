ALTER TABLE `weacon_scheduled_tasks`
  ADD COLUMN `interval_start_at` datetime(3) DEFAULT NULL,
  ADD COLUMN `interval_minutes` int unsigned DEFAULT NULL,
  ADD COLUMN `interval_end_at` datetime(3) DEFAULT NULL,
  ADD COLUMN `interval_next_run_at` datetime(3) DEFAULT NULL,
  ADD KEY `idx_scheduled_tasks_interval_due` (`enabled`, `interval_next_run_at`);

CREATE TABLE IF NOT EXISTS `weacon_orchestrator_dispatch_approvals` (
  `id` char(36) NOT NULL,
  `request_key` char(64) NOT NULL,
  `request_id` char(36) NOT NULL,
  `actor_sso_id` varchar(255) NOT NULL,
  `team_id` bigint unsigned NOT NULL,
  `source_agent_id` varchar(64) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `target_owner_sso_id` varchar(255) NOT NULL,
  `input_hash` char(64) NOT NULL,
  `input_json` json DEFAULT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'notifying',
  `decision` varchar(8) DEFAULT NULL,
  `operator_open_id` varchar(128) DEFAULT NULL,
  `message_id` varchar(128) DEFAULT NULL,
  `failure_code` varchar(32) DEFAULT NULL,
  `next_attempt_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `lease_id` char(36) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `expires_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_orchestrator_approval_request` (`request_key`),
  KEY `idx_orchestrator_approval_work` (`status`, `next_attempt_at`),
  KEY `idx_orchestrator_approval_expiry` (`status`, `expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
