ALTER TABLE `weacon_tasks`
  ADD COLUMN `task_create_action_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `setup_error`;
