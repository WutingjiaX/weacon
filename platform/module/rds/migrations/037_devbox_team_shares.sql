CREATE TABLE `weacon_devbox_team_shares` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `agent_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `team_id` bigint unsigned NOT NULL,
  `created_by` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_devbox_team_share` (`agent_id`,`team_id`),
  KEY `idx_devbox_team_share_team` (`team_id`),
  CONSTRAINT `fk_devbox_team_share_agent` FOREIGN KEY (`agent_id`) REFERENCES `weacon_agents` (`agent_id`) ON DELETE CASCADE,
  CONSTRAINT `fk_devbox_team_share_team` FOREIGN KEY (`team_id`) REFERENCES `weacon_teams` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `progress_seq` bigint NOT NULL DEFAULT -1 AFTER `pending_card_state`;

ALTER TABLE `weacon_user_bots`
  ADD COLUMN `help_text` TEXT NOT NULL DEFAULT ('') AFTER `system_prompt`;

CREATE TABLE IF NOT EXISTS `weacon_webhook_tokens` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `token_hash` char(64) COLLATE utf8mb4_bin NOT NULL,
  `token_prefix` varchar(12) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_by_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_webhook_tokens_hash` (`token_hash`),
  KEY `idx_webhook_tokens_created` (`created_at`,`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
