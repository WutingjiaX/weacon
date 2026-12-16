ALTER TABLE `weacon_user_bot_messages`
  ADD COLUMN `chat_type` varchar(16) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `feishu_chat_id`,
  ADD COLUMN `mentioned_bot` tinyint(1) DEFAULT NULL AFTER `chat_type`,
  ADD COLUMN `ingress_result` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `message_type`,
  ADD COLUMN `ingress_reason` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `ingress_result`,
  ADD COLUMN `completed_at` datetime(3) DEFAULT NULL AFTER `error`,
  ADD KEY `idx_user_bot_message_analytics` (`created_at`,`chat_type`,`ingress_result`),
  ADD KEY `idx_user_bot_message_bot_created` (`bot_id`,`created_at`);
