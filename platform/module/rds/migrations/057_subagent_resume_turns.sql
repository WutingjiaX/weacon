-- Additive: legacy first-dispatch records and their injection identities stay unchanged.
CREATE TABLE `weacon_subagent_turns` (
  `run_id` varchar(36) COLLATE utf8mb4_bin NOT NULL,
  `action_id` varchar(80) COLLATE utf8mb4_bin NOT NULL,
  `subagent_chat_id` varchar(64) NOT NULL,
  `main_chat_id` varchar(64) NOT NULL,
  `task_id` varchar(64) NOT NULL,
  `owner_sso_id` varchar(128) NOT NULL,
  `prompt` mediumtext NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'unknown',
  `answer` mediumtext DEFAULT NULL,
  `injected` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`run_id`),
  UNIQUE KEY `uk_subagent_turn_action` (`action_id`),
  KEY `idx_subagent_turn_active` (`subagent_chat_id`, `status`),
  KEY `idx_subagent_turn_injection` (`main_chat_id`, `injected`, `status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
