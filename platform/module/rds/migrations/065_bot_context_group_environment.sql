CREATE TABLE `weacon_bot_chat_origins` (
  `chat_id` varchar(64) NOT NULL,
  `bot_id` bigint unsigned NOT NULL,
  `conversation_id` varchar(36) NOT NULL,
  `feishu_chat_id` varchar(128) NOT NULL,
  `chat_type` varchar(16) NOT NULL,
  `requirement_id` bigint unsigned DEFAULT NULL,
  `source_message_id` bigint unsigned DEFAULT NULL,
  `chat_created_at` datetime(3) NOT NULL,
  `origin_evidence` varchar(32) NOT NULL DEFAULT 'creation',
  PRIMARY KEY (`chat_id`),
  KEY `idx_bot_chat_origin_time` (`bot_id`, `chat_type`, `chat_created_at`, `chat_id`),
  KEY `idx_bot_chat_origin_group` (`bot_id`, `feishu_chat_id`, `chat_created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_user_bot_group_initializations`
  ADD COLUMN `selected_agent_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  ADD COLUMN `selected_provider` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL;
