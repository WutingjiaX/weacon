ALTER TABLE `weacon_user_bots`
  ADD COLUMN `topic_auto_reply_enabled` tinyint NOT NULL DEFAULT 0,
  ADD COLUMN `topic_auto_reply_scope` varchar(16) NOT NULL DEFAULT 'all',
  ADD COLUMN `topic_auto_reply_chat_ids` json DEFAULT NULL;

ALTER TABLE `weacon_user_bot_messages`
  ADD COLUMN `trigger_source` varchar(32) DEFAULT NULL,
  ADD COLUMN `feishu_chat_mode` varchar(16) DEFAULT NULL,
  ADD COLUMN `feishu_thread_id` varchar(128) DEFAULT NULL;

ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `receive_id_type` varchar(16) NOT NULL DEFAULT 'chat_id',
  ADD COLUMN `receive_id` varchar(128) DEFAULT NULL,
  ADD COLUMN `delivered_chat_id` varchar(128) DEFAULT NULL,
  ADD COLUMN `source_chat_name` varchar(255) DEFAULT NULL;

CREATE TABLE `weacon_user_bot_topic_inbox` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `bot_id` bigint unsigned NOT NULL,
  `feishu_message_id` varchar(128) NOT NULL,
  `payload_encrypted` mediumtext DEFAULT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'pending',
  `attempt` int NOT NULL DEFAULT 0,
  `claim_token` varchar(36) DEFAULT NULL,
  `next_attempt_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `last_error` varchar(1024) DEFAULT NULL,
  `completed_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_topic_inbox_message` (`bot_id`, `feishu_message_id`),
  KEY `idx_topic_inbox_pending` (`bot_id`, `status`, `next_attempt_at`),
  KEY `idx_topic_inbox_completed` (`status`, `completed_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
