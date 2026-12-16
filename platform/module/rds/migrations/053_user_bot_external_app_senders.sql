ALTER TABLE `weacon_user_bot_conversations`
  ADD COLUMN `sender_kind` varchar(16) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_open_id`,
  ADD COLUMN `sender_external_id` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_kind`,
  ADD COLUMN `sender_app_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_external_id`,
  ADD COLUMN `sender_open_bot_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_app_id`,
  ADD KEY `idx_user_bot_principal` (`bot_id`,`feishu_chat_id`,`sender_kind`,`sender_external_id`);

ALTER TABLE `weacon_user_bot_messages`
  ADD COLUMN `sender_kind` varchar(16) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_open_id`,
  ADD COLUMN `sender_external_id` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_kind`,
  ADD COLUMN `sender_app_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_external_id`,
  ADD COLUMN `sender_open_bot_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_app_id`,
  ADD KEY `idx_user_bot_message_principal` (`sender_kind`,`sender_external_id`);

ALTER TABLE `weacon_user_bot_logs`
  ADD COLUMN `sender_kind` varchar(16) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_sso_id`,
  ADD COLUMN `sender_bot_id_hash` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_kind`,
  ADD KEY `idx_user_bot_log_sender_kind` (`sender_kind`,`occurred_at`);
