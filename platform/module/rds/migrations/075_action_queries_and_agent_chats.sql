-- Consolidated local-only migrations after applied schema 074.
-- Preserve statement order and retry guards; no data backfill or activation.

-- Expand-only. Guard each statement so an interrupted index build can be retried.
SET @weacon_cleanup_column = ' ADD COLUMN `cleanup_pending` tinyint unsigned GENERATED ALWAYS AS
  (CASE WHEN (
      (`action_type` = ''chat-session-transfer'' AND JSON_UNQUOTE(JSON_EXTRACT(`request_payload`, ''$.operation'')) IN (''download-read'', ''export-read'', ''upload-chunk''))
      OR `action_type` IN (''chat-search'', ''file-read'')
      OR (`action_type` = ''file-list'' AND JSON_UNQUOTE(JSON_EXTRACT(`request_payload`, ''$.operation'')) = ''read'')
    ) AND (
      `response_body` IS NOT NULL OR `status` IN (''queued'', ''delivered'', ''accepted'', ''running'')
      OR JSON_CONTAINS_PATH(`request_payload`, ''one'', ''$.dataBase64'') = 1
      OR (`action_type` = ''chat-search'' AND `request_payload` IS NOT NULL)
    ) THEN 1 ELSE 0 END) VIRTUAL, ALGORITHM=INPLACE, LOCK=NONE';

SET @weacon_action_query_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_reverse_actions' AND COLUMN_NAME = 'cleanup_pending'),
  'SELECT 1',
  CONCAT('ALTER TABLE `weacon_reverse_actions`', @weacon_cleanup_column)
);
PREPARE weacon_action_query_stmt FROM @weacon_action_query_ddl;
EXECUTE weacon_action_query_stmt;
DEALLOCATE PREPARE weacon_action_query_stmt;

SET @weacon_action_query_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_ws_actions' AND COLUMN_NAME = 'cleanup_pending'),
  'SELECT 1',
  CONCAT('ALTER TABLE `weacon_ws_actions`', @weacon_cleanup_column)
);
PREPARE weacon_action_query_stmt FROM @weacon_action_query_ddl;
EXECUTE weacon_action_query_stmt;
DEALLOCATE PREPARE weacon_action_query_stmt;

SET @weacon_action_query_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_reverse_actions' AND INDEX_NAME = 'idx_reverse_actions_cleanup'),
  'SELECT 1',
  'ALTER TABLE `weacon_reverse_actions` ADD INDEX `idx_reverse_actions_cleanup` (`cleanup_pending`, `expires_at`, `delivery_seq`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE weacon_action_query_stmt FROM @weacon_action_query_ddl;
EXECUTE weacon_action_query_stmt;
DEALLOCATE PREPARE weacon_action_query_stmt;

SET @weacon_action_query_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_ws_actions' AND INDEX_NAME = 'idx_ws_actions_cleanup'),
  'SELECT 1',
  'ALTER TABLE `weacon_ws_actions` ADD INDEX `idx_ws_actions_cleanup` (`cleanup_pending`, `expires_at`, `delivery_seq`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE weacon_action_query_stmt FROM @weacon_action_query_ddl;
EXECUTE weacon_action_query_stmt;
DEALLOCATE PREPARE weacon_action_query_stmt;

SET @weacon_action_query_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_action_dispatches' AND INDEX_NAME = 'idx_action_dispatch_history'),
  'SELECT 1',
  'ALTER TABLE `weacon_action_dispatches` ADD INDEX `idx_action_dispatch_history` (`agent_id`, `updated_at`, `action_id`, `action_type`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE weacon_action_query_stmt FROM @weacon_action_query_ddl;
EXECUTE weacon_action_query_stmt;
DEALLOCATE PREPARE weacon_action_query_stmt;

-- Additive schema for Weacon Agent preferences and conversation references.
SET @weacon_agent_default_provider_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weacon_agent_configs' AND COLUMN_NAME = 'default_provider') = 0,
  'ALTER TABLE `weacon_agent_configs` ADD COLUMN `default_provider` varchar(32) NOT NULL DEFAULT ''claude-code''',
  'SELECT 1'
);
PREPARE weacon_agent_default_provider_stmt FROM @weacon_agent_default_provider_ddl;
EXECUTE weacon_agent_default_provider_stmt;
DEALLOCATE PREPARE weacon_agent_default_provider_stmt;

CREATE TABLE IF NOT EXISTS `weacon_agent_chat_refs` (
  `chat_id` varchar(64) NOT NULL,
  `task_id` varchar(64) NOT NULL,
  `agent_config_id` bigint unsigned NOT NULL,
  `agent_legacy_id` bigint unsigned NOT NULL,
  `agent_scope` varchar(16) NOT NULL,
  `agent_team_id` bigint unsigned DEFAULT NULL,
  `agent_name` varchar(64) NOT NULL,
  `agent_revision_at_create` bigint unsigned NOT NULL,
  `source` varchar(16) NOT NULL,
  `main_chat_id` varchar(64) DEFAULT NULL,
  `source_message_id` varchar(64) DEFAULT NULL,
  `initiator_sso_id` varchar(128) NOT NULL,
  `request_key` char(64) COLLATE utf8mb4_bin NOT NULL,
  `input_hash` char(64) COLLATE utf8mb4_bin NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `chat_deleted_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`chat_id`),
  UNIQUE KEY `uk_agent_chat_request` (`request_key`),
  KEY `idx_agent_chat_config` (`agent_config_id`, `created_at`, `chat_id`),
  KEY `idx_agent_chat_main_message` (`main_chat_id`, `source_message_id`),
  KEY `idx_agent_chat_task` (`task_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
