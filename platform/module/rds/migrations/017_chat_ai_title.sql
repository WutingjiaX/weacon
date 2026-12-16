ALTER TABLE `weacon_task_chats`
  ADD COLUMN `title_source` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'initial_query' AFTER `title`,
  ADD COLUMN `title_generation_status` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'idle' AFTER `title_source`,
  ADD COLUMN `title_generation_action_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `title_generation_status`,
  ADD COLUMN `title_generated_at` timestamp NULL DEFAULT NULL AFTER `title_generation_action_id`;
