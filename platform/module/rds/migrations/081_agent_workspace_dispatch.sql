CREATE TABLE IF NOT EXISTS `weacon_agent_config_devboxes` (
  `agent_config_id` bigint unsigned NOT NULL,
  `agent_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `position` smallint unsigned NOT NULL,
  PRIMARY KEY (`agent_config_id`, `agent_id`),
  UNIQUE KEY `uk_agent_config_devbox_position` (`agent_config_id`, `position`),
  CONSTRAINT `fk_agent_config_devboxes_config` FOREIGN KEY (`agent_config_id`)
    REFERENCES `weacon_agent_configs` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_agent_task_dispatches` (
  `id` char(36) NOT NULL,
  `actor_sso_id` varchar(128) NOT NULL,
  `request_id` char(36) NOT NULL,
  `input_hash` char(64) NOT NULL,
  `source_agent_id` varchar(64) NOT NULL,
  `agent_config_id` bigint unsigned NOT NULL,
  `target_json` json NOT NULL,
  `parts_json` json DEFAULT NULL,
  `part_hashes` json NOT NULL,
  `status` varchar(20) NOT NULL,
  `devbox_id` varchar(64) DEFAULT NULL,
  `task_id` char(36) DEFAULT NULL,
  `task_action_id` char(36) DEFAULT NULL,
  `task_payload` json DEFAULT NULL,
  `chat_id` char(36) DEFAULT NULL,
  `first_message_id` char(36) DEFAULT NULL,
  `error` varchar(1000) DEFAULT NULL,
  `next_attempt_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `lease_id` char(36) DEFAULT NULL,
  `lease_until` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_agent_task_dispatch_request` (`actor_sso_id`, `request_id`),
  UNIQUE KEY `uk_agent_task_dispatch_task` (`task_id`),
  UNIQUE KEY `uk_agent_task_dispatch_chat` (`chat_id`),
  KEY `idx_agent_task_dispatch_work` (`status`, `next_attempt_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @weacon_dispatch_config_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_agent_configs' AND COLUMN_NAME = 'repository_template_id'),
  'SELECT 1',
  'ALTER TABLE `weacon_agent_configs` ADD COLUMN `repository_template_id` bigint unsigned DEFAULT NULL, ADD KEY `idx_agent_repository_template` (`repository_template_id`)'
);
PREPARE weacon_dispatch_config_stmt FROM @weacon_dispatch_config_ddl;
EXECUTE weacon_dispatch_config_stmt;
DEALLOCATE PREPARE weacon_dispatch_config_stmt;

SET @weacon_agent_workspace_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_agent_configs' AND COLUMN_NAME = 'bound_workspace'),
  'SELECT 1',
  'ALTER TABLE `weacon_agent_configs` ADD COLUMN `bound_workspace` json DEFAULT NULL'
);
PREPARE weacon_agent_workspace_stmt FROM @weacon_agent_workspace_ddl;
EXECUTE weacon_agent_workspace_stmt;
DEALLOCATE PREPARE weacon_agent_workspace_stmt;

SET @weacon_dispatch_workspace_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_agent_task_dispatches' AND COLUMN_NAME = 'bound_task_id'),
  'SELECT 1',
  'ALTER TABLE `weacon_agent_task_dispatches` ADD COLUMN `bound_task_id` varchar(64) DEFAULT NULL, ADD KEY `idx_agent_dispatch_bound_task` (`bound_task_id`)'
);
PREPARE weacon_dispatch_workspace_stmt FROM @weacon_dispatch_workspace_ddl;
EXECUTE weacon_dispatch_workspace_stmt;
DEALLOCATE PREPARE weacon_dispatch_workspace_stmt;

SET @weacon_web_agent_dispatch_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_agent_task_dispatches' AND COLUMN_NAME = 'source_chat_id'),
  'SELECT 1',
  'ALTER TABLE `weacon_agent_task_dispatches` ADD COLUMN `source_chat_id` varchar(64) DEFAULT NULL, ADD COLUMN `source_message_id` varchar(80) DEFAULT NULL, ADD COLUMN `web_input` json DEFAULT NULL, ADD KEY `idx_agent_dispatch_source_chat` (`source_chat_id`, `source_message_id`)'
);
PREPARE weacon_web_agent_dispatch_stmt FROM @weacon_web_agent_dispatch_ddl;
EXECUTE weacon_web_agent_dispatch_stmt;
DEALLOCATE PREPARE weacon_web_agent_dispatch_stmt;
