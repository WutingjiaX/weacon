CREATE TABLE `weacon_user_bot_transfers` (
  `request_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `bot_id` bigint unsigned NOT NULL,
  `team_id` bigint unsigned NOT NULL,
  `actor_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `previous_owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `previous_version` bigint unsigned NOT NULL,
  `config_version` bigint unsigned NOT NULL,
  `group_count` int unsigned NOT NULL,
  `chat_count` int unsigned NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`request_id`),
  KEY `idx_bot_transfer_history` (`bot_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
