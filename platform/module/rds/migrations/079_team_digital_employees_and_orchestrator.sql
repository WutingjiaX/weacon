CREATE TABLE IF NOT EXISTS `weacon_team_digital_employee_configs` (
  `team_id` bigint unsigned NOT NULL,
  `slot` bigint NOT NULL COMMENT '0 for the team orchestrator, DevBox row ID for a share',
  `devbox_id` bigint NOT NULL,
  `devbox_owner_sso_id` varchar(128) NOT NULL,
  `shared_by_member_id` bigint unsigned DEFAULT NULL,
  `task_id` varchar(64) DEFAULT NULL,
  `ai_agent_provider` varchar(32) DEFAULT NULL,
  `team_agent_id` bigint unsigned DEFAULT NULL,
  PRIMARY KEY (`team_id`, `slot`),
  CONSTRAINT `chk_team_digital_employee_config` CHECK (
    (`slot` = 0 AND `shared_by_member_id` IS NULL AND `task_id` IS NOT NULL
      AND `ai_agent_provider` IS NOT NULL AND `team_agent_id` IS NOT NULL)
    OR
    (`slot` > 0 AND `slot` = `devbox_id` AND `shared_by_member_id` IS NOT NULL
      AND `task_id` IS NULL AND `ai_agent_provider` IS NULL AND `team_agent_id` IS NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS `weacon_team_orchestrator_chats` (
  `team_id` bigint unsigned NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `task_id` varchar(64) NOT NULL,
  `owner_sso_id` varchar(128) NOT NULL,
  `owner_member_id` bigint unsigned NOT NULL,
  `grant_id` char(36) NOT NULL,
  PRIMARY KEY (`team_id`, `chat_id`),
  KEY `idx_orchestrator_chat_task` (`team_id`, `task_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @weacon_orchestrator_revision_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_team_digital_employee_configs' AND COLUMN_NAME = 'orchestrator_revision'),
  'SELECT 1',
  'ALTER TABLE `weacon_team_digital_employee_configs` ADD COLUMN `orchestrator_revision` char(36) DEFAULT NULL'
);
PREPARE weacon_orchestrator_revision_stmt FROM @weacon_orchestrator_revision_ddl;
EXECUTE weacon_orchestrator_revision_stmt;
DEALLOCATE PREPARE weacon_orchestrator_revision_stmt;

SET @weacon_orchestrator_tasks_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_team_digital_employee_configs' AND COLUMN_NAME = 'orchestrator_task_ids'),
  'SELECT 1',
  'ALTER TABLE `weacon_team_digital_employee_configs` ADD COLUMN `orchestrator_task_ids` json DEFAULT NULL'
);
PREPARE weacon_orchestrator_tasks_stmt FROM @weacon_orchestrator_tasks_ddl;
EXECUTE weacon_orchestrator_tasks_stmt;
DEALLOCATE PREPARE weacon_orchestrator_tasks_stmt;

SET @weacon_orchestrator_receipt_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_chat_operation_requests' AND COLUMN_NAME = 'orchestrator_team_id'),
  'SELECT 1',
  'ALTER TABLE `weacon_chat_operation_requests` ADD COLUMN `orchestrator_team_id` bigint unsigned DEFAULT NULL'
);
PREPARE weacon_orchestrator_receipt_stmt FROM @weacon_orchestrator_receipt_ddl;
EXECUTE weacon_orchestrator_receipt_stmt;
DEALLOCATE PREPARE weacon_orchestrator_receipt_stmt;
