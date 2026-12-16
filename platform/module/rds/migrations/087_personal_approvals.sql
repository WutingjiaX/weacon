ALTER TABLE `weacon_orchestrator_dispatch_approvals`
  ADD COLUMN `display_json` json DEFAULT NULL,
  ADD COLUMN `decision_channel` varchar(12) DEFAULT NULL,
  ADD COLUMN `decided_at` datetime(3) DEFAULT NULL,
  ADD COLUMN `recorded_at` datetime(3) DEFAULT NULL,
  ADD COLUMN `card_sync_at` datetime(3) DEFAULT NULL,
  ADD COLUMN `card_sync_attempts` int unsigned NOT NULL DEFAULT 0,
  ADD KEY `idx_approval_owner_due` (`target_owner_sso_id`, `status`, `expires_at`, `id`),
  ADD KEY `idx_approval_owner_history` (`target_owner_sso_id`, `recorded_at`, `id`),
  ADD KEY `idx_approval_card_sync` (`card_sync_at`, `id`);
