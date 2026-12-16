-- Empty task_id authorizes new workspaces. A bound workspace authorizes only its exact Task.
-- Existing team shares do not imply a grant when sharing is later disabled.
CREATE TABLE IF NOT EXISTS `weacon_agent_devbox_grants` (
  `agent_config_id` bigint unsigned NOT NULL,
  `task_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `devbox_id` bigint NOT NULL,
  `owner_sso_id` varchar(128) NOT NULL,
  `owner_member_id` bigint unsigned NOT NULL,
  PRIMARY KEY (`agent_config_id`, `task_id`, `devbox_id`),
  CONSTRAINT `fk_agent_grant_config` FOREIGN KEY (`agent_config_id`) REFERENCES `weacon_agent_configs` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_agent_grant_device` FOREIGN KEY (`devbox_id`) REFERENCES `weacon_agents` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_agent_grant_member` FOREIGN KEY (`owner_member_id`) REFERENCES `weacon_team_members` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
