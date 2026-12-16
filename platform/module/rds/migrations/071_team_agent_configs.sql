-- Expand only: personal Agent IDs, imports and legacy Bot bindings stay intact.
CREATE TABLE IF NOT EXISTS `weacon_team_agent_configs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `team_id` bigint unsigned NOT NULL,
  `name` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `agents_md` mediumtext NOT NULL,
  `skills` json NOT NULL,
  `revision` bigint unsigned NOT NULL DEFAULT 1,
  `created_by` varchar(128) NOT NULL,
  `updated_by` varchar(128) NOT NULL,
  `source_snapshot` json DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_team_agent_name` (`team_id`, `name`),
  KEY `idx_team_agent_updated` (`team_id`, `updated_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_agent_config_requests` (
  `actor_sso_id` varchar(128) NOT NULL,
  `request_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `input_hash` char(64) COLLATE utf8mb4_bin NOT NULL,
  `result_json` json DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`actor_sso_id`, `request_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_agent_config_changes` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `scope` varchar(16) NOT NULL,
  `config_id` bigint unsigned NOT NULL,
  `team_id` bigint unsigned DEFAULT NULL,
  `actor_sso_id` varchar(128) NOT NULL,
  `operation` varchar(32) NOT NULL,
  `version` varchar(80) NOT NULL,
  `changed_paths` json NOT NULL,
  `source_chat_id` varchar(64) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_agent_config_changes` (`scope`, `config_id`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @weacon_team_agent_column_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_user_bots'
      AND COLUMN_NAME = 'worktree_team_agent_config_id') = 0,
  'ALTER TABLE `weacon_user_bots` ADD COLUMN `worktree_team_agent_config_id` bigint unsigned DEFAULT NULL',
  'SELECT 1'
);
PREPARE weacon_team_agent_column_stmt FROM @weacon_team_agent_column_ddl;
EXECUTE weacon_team_agent_column_stmt;
DEALLOCATE PREPARE weacon_team_agent_column_stmt;

SET @weacon_team_agent_index_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_user_bots'
      AND INDEX_NAME = 'idx_bot_team_agent_config') = 0,
  'ALTER TABLE `weacon_user_bots` ADD KEY `idx_bot_team_agent_config` (`worktree_team_agent_config_id`)',
  'SELECT 1'
);
PREPARE weacon_team_agent_index_stmt FROM @weacon_team_agent_index_ddl;
EXECUTE weacon_team_agent_index_stmt;
DEALLOCATE PREPARE weacon_team_agent_index_stmt;
