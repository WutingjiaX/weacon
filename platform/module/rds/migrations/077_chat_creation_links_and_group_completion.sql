CREATE TABLE IF NOT EXISTS `weacon_chat_creation_links` (
  `target_chat_id` varchar(64) NOT NULL,
  `source_chat_id` varchar(64) NOT NULL,
  `creation_kind` varchar(24) NOT NULL,
  `source_message_id` varchar(80) DEFAULT NULL,
  `request_key` char(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`target_chat_id`),
  KEY `idx_chat_creation_source` (`source_chat_id`, `created_at`, `target_chat_id`),
  CONSTRAINT `fk_weacon_chat_creation_target` FOREIGN KEY (`target_chat_id`) REFERENCES `weacon_task_chats` (`chat_id`) ON DELETE CASCADE,
  CONSTRAINT `fk_weacon_chat_creation_source` FOREIGN KEY (`source_chat_id`) REFERENCES `weacon_task_chats` (`chat_id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_group_bot_completion_outbox` (
  `action_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_message_id` bigint unsigned NOT NULL,
  `recipient_sso_id` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `task_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `chat_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `provider` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `answer_encrypted` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `content_fallback` tinyint(1) NOT NULL DEFAULT 0,
  `status` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `attempts` int unsigned NOT NULL DEFAULT 0,
  `lease_token` varchar(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `next_attempt_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `expires_at` datetime(3) NOT NULL,
  `message_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `result_code` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `finished_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`action_id`),
  KEY `idx_group_bot_completion_pending` (`status`,`next_attempt_at`,`action_id`),
  KEY `idx_group_bot_completion_expiry` (`status`,`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
