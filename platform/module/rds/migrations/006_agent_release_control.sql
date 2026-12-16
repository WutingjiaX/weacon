CREATE TABLE IF NOT EXISTS `weacon_agent_releases` (
  `channel` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `target_version` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `updated_by_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`channel`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_agent_release_history` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `channel` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `previous_version` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `target_version` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `updated_by_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_agent_release_history_channel_created` (`channel`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO `weacon_agent_releases` (`channel`, `target_version`, `updated_by_sso_id`)
VALUES ('stable', '0.0.57', 'system:migration')
ON DUPLICATE KEY UPDATE `channel` = VALUES(`channel`);
