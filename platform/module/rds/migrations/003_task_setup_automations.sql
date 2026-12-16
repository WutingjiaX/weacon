ALTER TABLE `weacon_tasks`
  ADD COLUMN `worktree_status` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'creating' AFTER `status`,
  ADD COLUMN `setup_status` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending' AFTER `worktree_status`,
  ADD COLUMN `setup_blocking` tinyint(1) NOT NULL DEFAULT '0' AFTER `setup_status`,
  ADD COLUMN `setup_error` text COLLATE utf8mb4_unicode_ci AFTER `setup_blocking`,
  ADD KEY `idx_tasks_setup_status` (`setup_status`);

UPDATE `weacon_tasks`
   SET `worktree_status` = CASE WHEN `status` = 'failed' THEN 'failed' ELSE 'ready' END,
       `setup_status` = CASE WHEN `status` = 'failed' THEN 'skipped' ELSE 'succeeded' END
 WHERE `status` <> 'creating';

ALTER TABLE `weacon_task_chats`
  ADD COLUMN `pinned_at` timestamp NULL DEFAULT NULL AFTER `title`,
  ADD COLUMN `last_user_message_at` timestamp NULL DEFAULT NULL AFTER `pinned_at`,
  ADD KEY `idx_task_chats_order` (`task_id`, `pinned_at`, `last_user_message_at`, `created_at`);
