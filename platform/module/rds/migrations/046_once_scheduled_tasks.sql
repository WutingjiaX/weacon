ALTER TABLE `weacon_scheduled_tasks`
  ADD COLUMN `run_once_at` datetime(3) DEFAULT NULL AFTER `timezone`,
  ADD COLUMN `once_consumed_at` datetime(3) DEFAULT NULL AFTER `run_once_at`;

ALTER TABLE `weacon_user_bots`
  ADD COLUMN `scope` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'user' AFTER `id`,
  ADD COLUMN `team_id` bigint unsigned DEFAULT NULL AFTER `scope`,
  ADD COLUMN `devbox_cursor` int unsigned NOT NULL DEFAULT 0 AFTER `team_id`,
  ADD UNIQUE KEY `uniq_user_bots_app_id` (`app_id`),
  ADD KEY `idx_user_bots_team_updated` (`team_id`,`updated_at`),
  ADD CONSTRAINT `fk_user_bots_team` FOREIGN KEY (`team_id`) REFERENCES `weacon_teams` (`id`) ON DELETE CASCADE;

CREATE TABLE `weacon_user_bot_devboxes` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `bot_id` bigint unsigned NOT NULL,
  `agent_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `position` int unsigned NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_bot_devbox` (`bot_id`,`agent_id`),
  UNIQUE KEY `uk_user_bot_devbox_position` (`bot_id`,`position`),
  KEY `idx_user_bot_devbox_agent` (`agent_id`),
  CONSTRAINT `fk_user_bot_devbox_bot` FOREIGN KEY (`bot_id`) REFERENCES `weacon_user_bots` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_user_bot_devbox_agent` FOREIGN KEY (`agent_id`) REFERENCES `weacon_agents` (`agent_id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_user_bot_group_worktrees`
  ADD COLUMN `agent_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `requirement_id`,
  ADD COLUMN `assignment_position` int unsigned DEFAULT NULL AFTER `agent_id`,
  ADD KEY `idx_user_bot_group_agent` (`agent_id`);

UPDATE `weacon_user_bot_group_worktrees` binding
JOIN `weacon_tasks` task ON task.task_id = binding.task_id
SET binding.agent_id = task.agent_id
WHERE binding.agent_id IS NULL;
