ALTER TABLE `weacon_user_settings`
  ADD COLUMN `selected_team_id` bigint DEFAULT NULL AFTER `subagent_enabled`;
