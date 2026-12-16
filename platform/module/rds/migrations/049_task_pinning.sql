ALTER TABLE `weacon_tasks`
  ADD COLUMN `pinned_at` timestamp NULL AFTER `archived_at`,
  ADD KEY `idx_tasks_order` (`owner_sso_id`, `agent_id`, `archived_at`, `pinned_at`, `created_at`);
