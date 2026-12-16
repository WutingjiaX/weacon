-- Activation/contract: only apply after ALL Platform consumers run the 072 bridge.
-- Never roll back to a pre-bridge writer after any folder has been archived.
-- NULL active_slot permits multiple historical batches of the same directory.
ALTER TABLE `weacon_local_folders`
  ADD COLUMN `active_slot` tinyint GENERATED ALWAYS AS (IF(`archived_at` IS NULL, 1, NULL)) VIRTUAL,
  ADD UNIQUE KEY `uk_local_active_folder` (`owner_sso_id`, `agent_id`, `cwd_key`, `active_slot`),
  DROP INDEX `uk_local_folder_identity`;
