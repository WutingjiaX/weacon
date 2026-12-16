CREATE TABLE IF NOT EXISTS `weacon_requirement_sets` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `team_id` BIGINT UNSIGNED NOT NULL,
  `owner_sso_id` VARCHAR(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `name` VARCHAR(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `description` VARCHAR(2000) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_requirement_sets_team_created` (`team_id`,`created_at`),
  KEY `idx_requirement_sets_owner` (`owner_sso_id`),
  CONSTRAINT `fk_requirement_sets_team`
    FOREIGN KEY (`team_id`) REFERENCES `weacon_teams` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_requirements`
  ADD COLUMN `requirement_set_id` BIGINT UNSIGNED DEFAULT NULL AFTER `team_id`,
  ADD KEY `idx_requirements_set_created` (`requirement_set_id`,`created_at`),
  ADD CONSTRAINT `fk_requirements_set`
    FOREIGN KEY (`requirement_set_id`) REFERENCES `weacon_requirement_sets` (`id`) ON DELETE RESTRICT;

INSERT INTO `weacon_requirement_sets` (`team_id`, `owner_sso_id`, `name`, `description`)
SELECT t.id, t.created_by, '历史需求', '系统为存量需求自动创建的需求集'
  FROM `weacon_teams` t
 WHERE NOT EXISTS (
   SELECT 1 FROM `weacon_requirement_sets` rs
    WHERE rs.team_id = t.id AND rs.name = '历史需求'
 );

UPDATE `weacon_requirements` r
JOIN `weacon_requirement_sets` rs
  ON rs.team_id = r.team_id AND rs.name = '历史需求'
SET r.requirement_set_id = rs.id
WHERE r.requirement_set_id IS NULL;
