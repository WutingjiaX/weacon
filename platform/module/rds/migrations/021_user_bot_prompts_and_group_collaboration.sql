ALTER TABLE `weacon_user_bots`
  ADD COLUMN `system_prompt` TEXT NOT NULL DEFAULT ('') AFTER `provider`;

ALTER TABLE `weacon_user_bots`
  ADD COLUMN `allow_group_mentions_from_others` tinyint(1) NOT NULL DEFAULT 0 AFTER `repository_template_id`;

ALTER TABLE `weacon_user_bot_messages`
  ADD COLUMN `sender_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `sender_open_id`,
  ADD KEY `idx_user_bot_message_sender_sso` (`sender_sso_id`);
