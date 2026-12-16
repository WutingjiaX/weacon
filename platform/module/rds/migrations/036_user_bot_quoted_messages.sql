ALTER TABLE `weacon_user_bot_messages`
  ADD COLUMN `feishu_parent_message_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `feishu_message_id`,
  ADD COLUMN `resumed_from_chat_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `target_chat_id`;

ALTER TABLE `weacon_user_bot_messages`
  ADD KEY `idx_user_bot_message_parent` (`bot_id`,`feishu_chat_id`,`feishu_parent_message_id`);
