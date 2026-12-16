ALTER TABLE `weacon_tasks`
  ADD COLUMN `archive_job_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  ADD KEY `idx_tasks_archive_job` (`archive_job_id`);

CREATE TABLE `weacon_task_archive_jobs` (
  `job_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `task_ids` json NOT NULL,
  `archived` tinyint(1) NOT NULL,
  `status` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
  `error` text COLLATE utf8mb4_unicode_ci,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`job_id`),
  KEY `idx_task_archive_jobs_status_created` (`status`, `created_at`),
  KEY `idx_task_archive_jobs_owner` (`owner_sso_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
