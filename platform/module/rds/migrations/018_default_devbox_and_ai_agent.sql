-- 018: requirement workspaces, default execution targets, and scheduled-task followers.

ALTER TABLE `weacon_team_collaboration_configs`
  ADD COLUMN `requirement_association_fields` JSON NULL AFTER `inject_system_prompt`;

ALTER TABLE `weacon_requirements`
  ADD COLUMN `association_values` JSON NULL AFTER `description`;

UPDATE `weacon_team_collaboration_configs` SET `requirement_association_fields` = JSON_ARRAY()
 WHERE `requirement_association_fields` IS NULL;
UPDATE `weacon_requirements` SET `association_values` = JSON_OBJECT() WHERE `association_values` IS NULL;

ALTER TABLE `weacon_team_collaboration_configs`
  MODIFY `requirement_association_fields` JSON NOT NULL DEFAULT (JSON_ARRAY());
ALTER TABLE `weacon_requirements`
  MODIFY `association_values` JSON NOT NULL DEFAULT (JSON_OBJECT());

-- Both default columns are nullable on purpose: existing users and DevBoxes keep no default.

ALTER TABLE `weacon_user_settings`
  ADD COLUMN `default_devbox_agent_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `selected_team_id`;

ALTER TABLE `weacon_agents`
  ADD COLUMN `default_ai_agent_provider` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `name`;

-- Distinguish ordinary task conversations from requirement-space conversations.
ALTER TABLE `weacon_task_chats`
  ADD COLUMN `chat_kind` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'task-chat' AFTER `provider`,
  ADD KEY `idx_task_chats_kind` (`chat_kind`);

-- Feature workspaces use a hidden task record so the existing chat isolation,
-- provider homes, callbacks and collaboration machinery remain authoritative.
ALTER TABLE `weacon_tasks`
  ADD COLUMN `workspace_kind` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'task' AFTER `feature_id`,
  ADD COLUMN `feature_workspace_requirement_id` bigint unsigned
    GENERATED ALWAYS AS (IF(`workspace_kind` = 'feature', `requirement_id`, NULL)) STORED AFTER `workspace_kind`,
  ADD KEY `idx_tasks_workspace_kind` (`workspace_kind`),
  ADD UNIQUE KEY `uk_tasks_feature_workspace` (`owner_sso_id`, `agent_id`, `feature_workspace_requirement_id`);

ALTER TABLE `weacon_requirements`
  ADD COLUMN `deleted_at` datetime(3) DEFAULT NULL AFTER `association_values`,
  ADD KEY `idx_requirements_team_deleted_created` (`team_id`, `deleted_at`, `created_at`);

ALTER TABLE `weacon_scheduled_tasks`
  ADD COLUMN `target_type` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'task' AFTER `enabled`,
  ADD COLUMN `team_id` bigint unsigned DEFAULT NULL AFTER `target_type`,
  ADD COLUMN `requirement_id` bigint unsigned DEFAULT NULL AFTER `team_id`,
  ADD COLUMN `follower_sso_ids` json DEFAULT NULL AFTER `prompt`,
  ADD KEY `idx_scheduled_tasks_requirement` (`team_id`, `requirement_id`);
