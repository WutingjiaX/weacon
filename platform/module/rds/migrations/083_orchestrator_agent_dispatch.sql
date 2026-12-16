CREATE TABLE IF NOT EXISTS `weacon_team_digital_employee_agents` (
  `team_id` bigint unsigned NOT NULL,
  `agent_config_id` bigint unsigned NOT NULL,
  `owner_member_id` bigint unsigned NOT NULL,
  `revision` char(36) NOT NULL,
  PRIMARY KEY (`team_id`, `agent_config_id`),
  KEY `idx_digital_employee_agent_config` (`agent_config_id`),
  CONSTRAINT `fk_digital_employee_agent_team` FOREIGN KEY (`team_id`) REFERENCES `weacon_teams` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_digital_employee_agent_config` FOREIGN KEY (`agent_config_id`) REFERENCES `weacon_agent_configs` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @weacon_agent_description_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_agent_configs' AND COLUMN_NAME = 'description'),
  'SELECT 1',
  'ALTER TABLE `weacon_agent_configs` ADD COLUMN `description` varchar(1000) NOT NULL DEFAULT (SPACE(0))'
);
PREPARE weacon_agent_description_stmt FROM @weacon_agent_description_ddl;
EXECUTE weacon_agent_description_stmt;
DEALLOCATE PREPARE weacon_agent_description_stmt;

SET @weacon_orchestrator_agent_approval_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_orchestrator_dispatch_approvals' AND COLUMN_NAME = 'agent_config_id'),
  'SELECT 1',
  'ALTER TABLE `weacon_orchestrator_dispatch_approvals` ADD COLUMN `agent_config_id` bigint unsigned DEFAULT NULL'
);
PREPARE weacon_orchestrator_agent_approval_stmt FROM @weacon_orchestrator_agent_approval_ddl;
EXECUTE weacon_orchestrator_agent_approval_stmt;
DEALLOCATE PREPARE weacon_orchestrator_agent_approval_stmt;

SET @weacon_orchestrator_agent_dispatch_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_agent_task_dispatches' AND COLUMN_NAME = 'orchestrator_agent_grant'),
  'SELECT 1',
  'ALTER TABLE `weacon_agent_task_dispatches` ADD COLUMN `orchestrator_agent_grant` json DEFAULT NULL'
);
PREPARE weacon_orchestrator_agent_dispatch_stmt FROM @weacon_orchestrator_agent_dispatch_ddl;
EXECUTE weacon_orchestrator_agent_dispatch_stmt;
DEALLOCATE PREPARE weacon_orchestrator_agent_dispatch_stmt;
