CREATE TABLE `weacon_chat_user_references` (
  `id` char(36) NOT NULL,
  `target_chat_id` varchar(64) NOT NULL,
  `target_task_id` varchar(64) NOT NULL,
  `target_agent_id` varchar(64) NOT NULL,
  `actor_sso_id` varchar(128) NOT NULL,
  `requirement_id` bigint unsigned NOT NULL,
  `user_id` varchar(128) NOT NULL,
  `user_name` varchar(255) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'queued',
  `total` int unsigned NOT NULL DEFAULT 0,
  `completed` int unsigned NOT NULL DEFAULT 0,
  `error` text,
  `used_at` datetime(3) DEFAULT NULL,
  `lease_token` char(36) DEFAULT NULL,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_user_reference_chat` (`target_chat_id`, `user_id`, `status`),
  KEY `idx_user_reference_task` (`target_task_id`, `status`),
  KEY `idx_user_reference_work` (`status`, `lease_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `weacon_chat_user_reference_sessions` (
  `reference_id` char(36) NOT NULL,
  `source_chat_id` varchar(64) NOT NULL,
  `source_task_id` varchar(64) NOT NULL,
  `source_agent_id` varchar(64) NOT NULL,
  `owner_sso_id` varchar(128) NOT NULL,
  `session_id` varchar(255) NOT NULL,
  `provider` varchar(32) NOT NULL,
  `title` varchar(255) DEFAULT NULL,
  `transfer_id` char(36) NOT NULL,
  `transfer_cleaned` tinyint unsigned NOT NULL DEFAULT 0,
  `status` varchar(16) NOT NULL DEFAULT 'pending',
  `byte_size` bigint unsigned DEFAULT NULL,
  `sha256` char(64) DEFAULT NULL,
  `snapshot_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`reference_id`, `source_chat_id`),
  KEY `idx_user_reference_source` (`source_chat_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `weacon_subagent_notification_outbox` (
  `action_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `chat_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `attempts` int unsigned NOT NULL DEFAULT 0,
  `next_attempt_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `lease_token` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`action_id`),
  KEY `idx_subagent_notify_pending` (`status`, `next_attempt_at`, `lease_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
