-- 012: subagent runs + user settings + task chat parent linkage
--
-- Weacon 平台侧「Subagent MCP 派发」能力的数据层：
--   weacon_subagent_runs  —— 记录每次后台 subagent 派发的归属与生命周期（结论回注 main chat 用）。
--   weacon_user_settings  —— 用户维度个人配置（首个字段：是否启用 subagent 后台派发）。
--   weacon_task_chats.parent_chat_id —— subagent chat 指向其 main chat，支撑左侧对话列表 main→subagent 树渲染。

CREATE TABLE IF NOT EXISTS `weacon_subagent_runs` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `subagent_chat_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `subagent_session_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `main_chat_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `main_session_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `main_task_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `label` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `prompt` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'dispatched',
  `answer` mediumtext COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `injected` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_subagent_run_chat` (`subagent_chat_id`),
  KEY `idx_subagent_run_main_chat` (`main_chat_id`),
  KEY `idx_subagent_run_owner` (`owner_sso_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_user_settings` (
  `sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `subagent_enabled` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`sso_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_task_chats`
  ADD COLUMN `parent_chat_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  ADD KEY `idx_task_chats_parent` (`parent_chat_id`);

-- Expand-only repository-template storage. Keep the legacy requirement-template
-- table authoritative until a later contract migration switches runtime reads.
CREATE TABLE IF NOT EXISTS `weacon_repository_templates` LIKE `weacon_requirement_templates`;

INSERT INTO `weacon_repository_templates`
  (`id`, `team_id`, `created_by`, `name`, `description`, `repo_config`, `created_at`, `updated_at`)
SELECT
  `id`, `team_id`, `created_by`, `name`, `description`, `repo_config`, `created_at`, `updated_at`
FROM `weacon_requirement_templates`
ON DUPLICATE KEY UPDATE
  `team_id` = VALUES(`team_id`),
  `created_by` = VALUES(`created_by`),
  `name` = VALUES(`name`),
  `description` = VALUES(`description`),
  `repo_config` = VALUES(`repo_config`),
  `created_at` = VALUES(`created_at`),
  `updated_at` = VALUES(`updated_at`);
