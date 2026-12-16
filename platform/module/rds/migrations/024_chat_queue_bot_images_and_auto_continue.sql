CREATE TABLE IF NOT EXISTS `weacon_chat_message_queue` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `message_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `action_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `chat_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `task_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `prompt_text` mediumtext COLLATE utf8mb4_unicode_ci NOT NULL,
  `payload_json` json NOT NULL,
  `status` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
  `attempt_count` int unsigned NOT NULL DEFAULT 0,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `dispatched_at` datetime(3) DEFAULT NULL,
  `completed_at` datetime(3) DEFAULT NULL,
  `last_error` text COLLATE utf8mb4_unicode_ci,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_chat_message_queue_message` (`message_id`),
  UNIQUE KEY `uk_chat_message_queue_action` (`action_id`),
  KEY `idx_chat_message_queue_fifo` (`chat_id`,`status`,`id`),
  KEY `idx_chat_message_queue_lease` (`status`,`lease_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `response_images_json` JSON DEFAULT NULL AFTER `pending_card_state`,
  ADD COLUMN `response_images_error` varchar(1024) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `response_images_json`;

ALTER TABLE `weacon_user_settings`
  ADD COLUMN `claude_auto_continue_enabled` tinyint(1) NOT NULL DEFAULT 0 AFTER `subagent_enabled`;
