-- One receipt per actor and CLI mutation. No prompt, requirement text or credentials.
CREATE TABLE IF NOT EXISTS `weacon_workspace_create_requests` (
  `actor_sso_id` varchar(128) COLLATE utf8mb4_bin NOT NULL,
  `request_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `input_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `requirement_id` bigint unsigned DEFAULT NULL,
  `task_id` varchar(64) DEFAULT NULL,
  `action_id` varchar(64) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`actor_sso_id`, `request_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
