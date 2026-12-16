ALTER TABLE `weacon_notify_form_interactions`
  ADD COLUMN `card_update_status` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending' AFTER `status`,
  ADD COLUMN `card_update_attempt_count` int unsigned NOT NULL DEFAULT 0 AFTER `card_update_status`,
  ADD COLUMN `card_update_next_attempt_at` datetime(3) DEFAULT NULL AFTER `card_update_attempt_count`,
  ADD COLUMN `card_update_error` varchar(1024) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `card_update_next_attempt_at`,
  ADD COLUMN `card_updated_at` datetime(3) DEFAULT NULL AFTER `card_update_error`,
  ADD KEY `idx_notify_form_card_update` (`status`,`card_update_status`,`card_update_next_attempt_at`,`updated_at`);

CREATE TABLE IF NOT EXISTS `weacon_notify_webhook_invocations` (
  `invocation_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `interaction_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `action_key` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_sso_id` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `target_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `payload_encrypted` mediumtext COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
  `attempt_count` int unsigned NOT NULL DEFAULT 0,
  `next_attempt_at` datetime(3) DEFAULT NULL,
  `last_error` varchar(1024) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `response_status` int DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `completed_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`invocation_id`),
  UNIQUE KEY `uk_notify_webhook_action` (`interaction_id`,`action_key`),
  KEY `idx_notify_webhook_work` (`status`,`next_attempt_at`,`updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_user_bots`
  ADD COLUMN `worktree_welcome_text` text COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `help_text`,
  ADD COLUMN `worktree_welcome_actions_json` json DEFAULT NULL AFTER `worktree_welcome_text`;

ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `worktree_welcome_text` text COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `card_kind`,
  ADD COLUMN `worktree_welcome_actions_json` json DEFAULT NULL AFTER `worktree_welcome_text`;

CREATE TABLE IF NOT EXISTS `weacon_user_bot_worktree_welcome_invocations` (
  `event_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `bot_id` bigint unsigned NOT NULL,
  `message_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `action_index` int unsigned NOT NULL,
  `operator_open_id` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'processing',
  `last_error` varchar(1024) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`event_id`),
  KEY `idx_worktree_welcome_invocation` (`bot_id`,`message_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
