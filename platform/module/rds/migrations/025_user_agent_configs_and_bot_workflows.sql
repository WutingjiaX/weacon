CREATE TABLE IF NOT EXISTS `weacon_platform_settings` (
  `setting_key` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `setting_value` mediumtext COLLATE utf8mb4_unicode_ci NOT NULL,
  `updated_by_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_user_agent_configs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `name` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `agents_md` mediumtext COLLATE utf8mb4_unicode_ci NOT NULL,
  `skills` json NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_agent_config_name` (`owner_sso_id`, `name`),
  KEY `idx_user_agent_configs_updated` (`owner_sso_id`, `updated_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_user_agent_config_imports` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `importer_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `agent_config_id` bigint unsigned NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_agent_config_import` (`importer_sso_id`, `agent_config_id`),
  KEY `idx_user_agent_config_import_agent` (`agent_config_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @weacon_share_column_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'weacon_user_agent_configs'
      AND COLUMN_NAME = 'share_token') = 0,
  'ALTER TABLE `weacon_user_agent_configs` ADD COLUMN `share_token` char(43) COLLATE utf8mb4_bin DEFAULT NULL AFTER `skills`',
  'SELECT 1'
);
PREPARE weacon_share_column_stmt FROM @weacon_share_column_ddl;
EXECUTE weacon_share_column_stmt;
DEALLOCATE PREPARE weacon_share_column_stmt;

SET @weacon_share_index_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'weacon_user_agent_configs'
      AND INDEX_NAME = 'uk_user_agent_config_share_token') = 0,
  'ALTER TABLE `weacon_user_agent_configs` ADD UNIQUE KEY `uk_user_agent_config_share_token` (`share_token`)',
  'SELECT 1'
);
PREPARE weacon_share_index_stmt FROM @weacon_share_index_ddl;
EXECUTE weacon_share_index_stmt;
DEALLOCATE PREPARE weacon_share_index_stmt;

SET @weacon_bot_agent_column_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'weacon_user_bots'
      AND COLUMN_NAME = 'worktree_agent_config_id') = 0,
  'ALTER TABLE `weacon_user_bots` ADD COLUMN `worktree_agent_config_id` bigint unsigned DEFAULT NULL AFTER `worktree_provider`',
  'SELECT 1'
);
PREPARE weacon_bot_agent_column_stmt FROM @weacon_bot_agent_column_ddl;
EXECUTE weacon_bot_agent_column_stmt;
DEALLOCATE PREPARE weacon_bot_agent_column_stmt;

SET @weacon_bot_agent_index_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'weacon_user_bots'
      AND INDEX_NAME = 'idx_user_bots_worktree_agent_config') = 0,
  'ALTER TABLE `weacon_user_bots` ADD KEY `idx_user_bots_worktree_agent_config` (`worktree_agent_config_id`)',
  'SELECT 1'
);
PREPARE weacon_bot_agent_index_stmt FROM @weacon_bot_agent_index_ddl;
EXECUTE weacon_bot_agent_index_stmt;
DEALLOCATE PREPARE weacon_bot_agent_index_stmt;

ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `card_kind` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'turn' AFTER `card_state`,
  ADD COLUMN `target_task_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `platform_url`,
  ADD COLUMN `target_action_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `target_task_id`,
  ADD COLUMN `setup_stage_rank` int unsigned NOT NULL DEFAULT 0 AFTER `target_action_id`,
  ADD UNIQUE KEY `uk_user_bot_outbox_worktree_task` (`card_kind`,`target_task_id`);

ALTER TABLE `weacon_user_bot_messages`
  ADD COLUMN `feishu_create_time` bigint unsigned DEFAULT NULL AFTER `feishu_chat_id`;

ALTER TABLE `weacon_user_bot_outbox`
  ADD KEY `idx_user_bot_outbox_sent_message` (`bot_id`,`feishu_chat_id`,`sent_message_id`);
