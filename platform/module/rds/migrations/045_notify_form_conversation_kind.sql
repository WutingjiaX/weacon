ALTER TABLE `weacon_notify_form_interactions`
  ADD COLUMN `submission_action_key` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `submission_action_id`,
  ADD COLUMN `dispatched_chat_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `submission_action_key`;
