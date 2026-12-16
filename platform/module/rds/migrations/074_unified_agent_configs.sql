-- Expand only. Copy/activation is an explicit stopped-writer maintenance operation.
-- Never backfill these tables while a legacy Platform writer is running.
CREATE TABLE IF NOT EXISTS `weacon_agent_configs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `type` varchar(16) COLLATE utf8mb4_bin NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `team_id` bigint unsigned DEFAULT NULL,
  `name` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `agents_md` mediumtext NOT NULL,
  `skills` json NOT NULL,
  `revision` bigint unsigned NOT NULL DEFAULT 1,
  `share_token` char(43) COLLATE utf8mb4_bin DEFAULT NULL,
  `created_by` varchar(128) NOT NULL,
  `updated_by` varchar(128) NOT NULL,
  `source_snapshot` json DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_agent_personal_name` (`owner_sso_id`, `name`),
  UNIQUE KEY `uk_agent_team_name` (`team_id`, `name`),
  UNIQUE KEY `uk_agent_share_token` (`share_token`),
  KEY `idx_agent_personal_updated` (`owner_sso_id`, `updated_at`, `id`),
  KEY `idx_agent_team_updated` (`team_id`, `updated_at`, `id`),
  CONSTRAINT `chk_agent_ownership` CHECK (
    (`type` = 'personal' AND `owner_sso_id` IS NOT NULL AND `team_id` IS NULL)
    OR (`type` = 'team' AND `team_id` IS NOT NULL AND `owner_sso_id` IS NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Keep aliases after deletion: historical references must never resolve to a new Agent.
CREATE TABLE IF NOT EXISTS `weacon_agent_config_legacy_ids` (
  `legacy_type` varchar(16) COLLATE utf8mb4_bin NOT NULL,
  `legacy_id` bigint unsigned NOT NULL,
  `agent_config_id` bigint unsigned NOT NULL,
  PRIMARY KEY (`legacy_type`, `legacy_id`),
  UNIQUE KEY `uk_agent_legacy_target` (`agent_config_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_agent_config_imports` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `importer_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `importer_team_id` bigint unsigned DEFAULT NULL,
  `agent_config_id` bigint unsigned NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_agent_personal_import` (`importer_sso_id`, `agent_config_id`),
  UNIQUE KEY `uk_agent_team_import` (`importer_team_id`, `agent_config_id`),
  KEY `idx_agent_import_target` (`agent_config_id`),
  CONSTRAINT `chk_agent_import_owner` CHECK (
    (`importer_sso_id` IS NOT NULL AND `importer_team_id` IS NULL)
    OR (`importer_sso_id` IS NULL AND `importer_team_id` IS NOT NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @weacon_agent_binding_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_user_bots' AND COLUMN_NAME = 'agent_config_id') = 0,
  'ALTER TABLE `weacon_user_bots` ADD COLUMN `agent_config_id` bigint unsigned DEFAULT NULL, ADD KEY `idx_bot_agent_config` (`agent_config_id`)',
  'SELECT 1'
);
PREPARE weacon_agent_binding_stmt FROM @weacon_agent_binding_ddl;
EXECUTE weacon_agent_binding_stmt;
DEALLOCATE PREPARE weacon_agent_binding_stmt;

-- Additive, optional gate: old Platform releases never read this table.
CREATE TABLE IF NOT EXISTS weacon_user_bot_turn_controls (
  control_id CHAR(36) NOT NULL PRIMARY KEY,
  source_message_id BIGINT UNSIGNED NOT NULL,
  bot_id BIGINT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  phase VARCHAR(16) NOT NULL,
  target_action_id VARCHAR(80) NULL,
  expected_run_id VARCHAR(180) NULL,
  operation VARCHAR(16) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'idle',
  outcome VARCHAR(16) NULL,
  delivery_message_id CHAR(36) NULL,
  operator_open_id VARCHAR(128) NULL,
  dispatched_at DATETIME(3) NULL,
  attempt INT UNSIGNED NOT NULL DEFAULT 0,
  lease_token CHAR(36) NULL,
  lease_expires_at DATETIME(3) NULL,
  next_attempt_at DATETIME(3) NULL,
  last_error VARCHAR(1024) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_weacon_bot_turn_control_message (source_message_id),
  KEY idx_weacon_bot_turn_control_work (status, next_attempt_at, lease_expires_at),
  CONSTRAINT fk_weacon_turn_control_message FOREIGN KEY (source_message_id)
    REFERENCES weacon_user_bot_messages (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
