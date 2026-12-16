-- 019: Meego identity cache and one-to-one requirement source bindings.

CREATE TABLE `weacon_meego_user_mappings` (
  `sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `meego_user_key` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `meego_status` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `resolved_at` datetime(3) NOT NULL,
  `expires_at` datetime(3) NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`sso_id`),
  UNIQUE KEY `uk_meego_user_email` (`email`),
  UNIQUE KEY `uk_meego_user_key` (`meego_user_key`),
  KEY `idx_meego_user_expiry` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `weacon_requirement_meego_links` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `requirement_id` bigint unsigned NOT NULL,
  `team_id` bigint unsigned NOT NULL,
  `url` varchar(512) COLLATE utf8mb4_unicode_ci NOT NULL,
  `project_key` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `project_simple_name` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `work_item_type_key` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `work_item_id` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `state_key` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `meego_created_at` bigint DEFAULT NULL,
  `meego_updated_at` bigint DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_requirement_meego_requirement` (`requirement_id`),
  UNIQUE KEY `uk_requirement_meego_item` (`team_id`,`project_key`,`work_item_type_key`,`work_item_id`),
  KEY `idx_requirement_meego_item` (`project_key`,`work_item_type_key`,`work_item_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
