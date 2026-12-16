ALTER TABLE `weacon_user_bots`
  ADD COLUMN `group_reply_mode` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'update_card'
    AFTER `allow_cross_team_group_mentions`;

ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `delivery_mode` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'update_card'
    AFTER `card_kind`,
  ADD COLUMN `processing_card_retracted_at` datetime(3) DEFAULT NULL
    AFTER `sent_message_id`,
  ADD COLUMN `terminal_message_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL
    AFTER `processing_card_retracted_at`;
