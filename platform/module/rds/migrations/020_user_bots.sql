CREATE TABLE IF NOT EXISTS `weacon_user_bots` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `app_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `app_secret_encrypted` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_open_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `conversation_enabled` tinyint(1) NOT NULL DEFAULT 0,
  `agent_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `task_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `provider` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `worktree_agent_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `worktree_provider` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `repository_template_id` bigint unsigned DEFAULT NULL,
  `config_version` bigint unsigned NOT NULL DEFAULT 1,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_user_bots_owner_app` (`owner_sso_id`,`app_id`),
  KEY `idx_user_bots_owner_updated` (`owner_sso_id`,`updated_at`),
  KEY `idx_user_bots_repository_template` (`repository_template_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_user_bot_connections` (
  `bot_id` bigint unsigned NOT NULL,
  `config_version` bigint unsigned NOT NULL,
  `holder_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `status` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'disconnected',
  `connected_at` datetime(3) DEFAULT NULL,
  `last_heartbeat_at` datetime(3) DEFAULT NULL,
  `last_event_at` datetime(3) DEFAULT NULL,
  `retry_at` datetime(3) DEFAULT NULL,
  `failure_count` int unsigned NOT NULL DEFAULT 0,
  `last_error` varchar(1024) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`bot_id`),
  KEY `idx_user_bot_connections_lease` (`lease_expires_at`),
  KEY `idx_user_bot_connections_retry` (`status`,`retry_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_user_bot_conversations` (
  `conversation_id` varchar(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `bot_id` bigint unsigned NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `feishu_chat_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `sender_open_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `current_chat_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `generation` int unsigned NOT NULL DEFAULT 0,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`conversation_id`),
  UNIQUE KEY `uniq_user_bot_p2p` (`bot_id`,`feishu_chat_id`,`sender_open_id`),
  KEY `idx_user_bot_conversation_chat` (`current_chat_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_user_bot_messages` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `bot_id` bigint unsigned NOT NULL,
  `conversation_id` varchar(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `feishu_message_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `feishu_chat_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `sender_open_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `message_type` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `content_encrypted` mediumtext COLLATE utf8mb4_unicode_ci,
  `command` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
  `target_task_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `target_chat_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `target_provider` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `action_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `attempt` int unsigned NOT NULL DEFAULT 0,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `reply_message_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `error` varchar(1024) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_user_bot_message` (`bot_id`,`feishu_message_id`),
  UNIQUE KEY `uniq_user_bot_action` (`action_id`),
  KEY `idx_user_bot_message_queue` (`status`,`lease_expires_at`,`created_at`),
  KEY `idx_user_bot_conversation_queue` (`conversation_id`,`status`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_user_bot_outbox` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `bot_id` bigint unsigned NOT NULL,
  `source_message_id` bigint unsigned DEFAULT NULL,
  `idempotency_key` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `feishu_chat_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `reply_to_message_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `content_encrypted` mediumtext COLLATE utf8mb4_unicode_ci NOT NULL,
  `card_state` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'conclusion',
  `pending_content_encrypted` mediumtext COLLATE utf8mb4_unicode_ci,
  `pending_card_state` varchar(24) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `platform_url` varchar(2048) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `attempt` int unsigned NOT NULL DEFAULT 0,
  `next_attempt_at` datetime(3) DEFAULT NULL,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `sent_message_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `error` varchar(1024) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_user_bot_outbox_key` (`idempotency_key`),
  KEY `idx_user_bot_outbox_queue` (`status`,`next_attempt_at`,`lease_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_requirements`
  ADD COLUMN `feishu_chat_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `association_values`,
  ADD UNIQUE KEY `uniq_requirements_team_feishu_chat` (`team_id`,`feishu_chat_id`);

CREATE TABLE IF NOT EXISTS `weacon_user_bot_group_worktrees` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `bot_id` bigint unsigned NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `feishu_chat_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `feishu_chat_name` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `team_id` bigint unsigned NOT NULL,
  `requirement_id` bigint unsigned NOT NULL,
  `task_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_user_bot_group_worktree` (`bot_id`,`feishu_chat_id`),
  UNIQUE KEY `uniq_user_bot_group_task` (`task_id`),
  KEY `idx_user_bot_group_requirement` (`requirement_id`),
  KEY `idx_user_bot_group_owner` (`owner_sso_id`,`team_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
