CREATE TABLE IF NOT EXISTS `weacon_chat_collaborations` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `chat_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_chat_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_task_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `target_owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `prompt` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_chat_collaboration_chat` (`chat_id`),
  KEY `idx_chat_collaboration_source_task` (`source_owner_sso_id`,`source_task_id`),
  KEY `idx_chat_collaboration_target` (`target_owner_sso_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
