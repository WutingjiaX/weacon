ALTER TABLE `weacon_scheduled_tasks`
  ADD COLUMN `request_id` varchar(36) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `schedule_id`,
  ADD UNIQUE KEY `uk_scheduled_tasks_owner_request` (`owner_sso_id`, `request_id`);
