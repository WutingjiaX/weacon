CREATE TABLE IF NOT EXISTS `weacon_team_collaboration_configs` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `team_id` BIGINT UNSIGNED NOT NULL,
  `system_prompt` TEXT NOT NULL,
  `inject_system_prompt` TINYINT(1) NOT NULL DEFAULT 1,
  `updated_by` VARCHAR(255) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_weacon_team_collaboration_config_team` (`team_id`),
  CONSTRAINT `fk_weacon_team_collaboration_config_team`
    FOREIGN KEY (`team_id`) REFERENCES `weacon_teams` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
