ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `interaction_request_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `card_state`,
  ADD COLUMN `interaction_key` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `interaction_request_id`,
  ADD COLUMN `interaction_questions_json` mediumtext COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `interaction_key`,
  ADD COLUMN `interaction_answers_json` mediumtext COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `interaction_questions_json`,
  ADD COLUMN `interaction_operator_open_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `interaction_answers_json`,
  ADD COLUMN `interaction_status` varchar(24) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `interaction_operator_open_id`,
  ADD COLUMN `interaction_submission_action_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `interaction_status`,
  ADD COLUMN `interaction_next_attempt_at` datetime(3) DEFAULT NULL AFTER `interaction_submission_action_id`,
  ADD COLUMN `interaction_attempt_count` int unsigned NOT NULL DEFAULT 0 AFTER `interaction_next_attempt_at`,
  ADD KEY `idx_user_bot_interaction` (`interaction_status`,`interaction_next_attempt_at`,`updated_at`);
