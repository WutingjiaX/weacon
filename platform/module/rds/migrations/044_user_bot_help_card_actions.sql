CREATE TABLE IF NOT EXISTS `weacon_user_bot_worktree_welcome_cooldowns` (
  `bot_id` bigint unsigned NOT NULL,
  `message_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `action_index` int unsigned NOT NULL,
  `operator_open_id` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `trigger_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `last_event_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `last_triggered_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`bot_id`,`message_id`,`action_index`,`operator_open_id`),
  KEY `idx_worktree_welcome_cooldown_time` (`last_triggered_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_user_bots`
  ADD COLUMN `help_actions_json` json DEFAULT NULL AFTER `help_text`;

ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `help_actions_json` json DEFAULT NULL AFTER `card_kind`;

ALTER TABLE `weacon_user_bot_messages`
  ADD COLUMN `routing_intent` varchar(24) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `command`,
  ADD COLUMN `card_action_conversation_kind` varchar(24) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `routing_intent`;
