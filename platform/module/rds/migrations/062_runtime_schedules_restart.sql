-- Expand-only: callbacks and transport heartbeats cannot renew runtime snapshots.
-- Leave existing rows NULL until a complete activeChatIds report is received.
ALTER TABLE `weacon_agents`
  ADD COLUMN `runtime_report_at` timestamp(3) NULL DEFAULT NULL AFTER `active_chats`;


-- Additive expansion: legacy automatic runs and their slot constraint are untouched.
CREATE TABLE IF NOT EXISTS `weacon_scheduled_task_manual_runs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `run_id` varchar(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `schedule_id` varchar(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `scheduled_for` datetime(3) NOT NULL,
  `trigger_request_id` varchar(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `misfire` tinyint(1) NOT NULL DEFAULT '0',
  `status` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
  `chat_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `chat_created` tinyint(1) NOT NULL DEFAULT '0',
  `task_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `action_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `config_json` json NOT NULL,
  `attempt` int unsigned NOT NULL DEFAULT '0',
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `trigger_notified_at` datetime(3) DEFAULT NULL,
  `error` varchar(1024) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_scheduled_manual_run_id` (`run_id`),
  UNIQUE KEY `uk_scheduled_manual_action` (`action_id`),
  UNIQUE KEY `uk_scheduled_manual_request` (`schedule_id`, `trigger_request_id`),
  KEY `idx_scheduled_manual_owner` (`owner_sso_id`, `created_at`),
  KEY `idx_scheduled_manual_queue` (`status`, `lease_expires_at`, `created_at`),
  KEY `idx_scheduled_manual_active` (`schedule_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- Expand-only. Database-maintained values also cover writes from old releases.
-- Preserve legacy SELECT coercions without strict-DML errors on JSON null or malformed strings.
-- Separate virtual-column and index operations so both can require online DDL.
ALTER TABLE `weacon_action_dispatches`
  ADD COLUMN `restart_pending` tinyint unsigned GENERATED ALWAYS AS
    (CASE WHEN `action_type` = 'restart-agent' AND `status` NOT IN ('done', 'failed') THEN 1 ELSE 0 END) VIRTUAL,
  ADD COLUMN `restart_sequence_digits` longtext GENERATED ALWAYS AS
    (CASE WHEN `action_type` = 'restart-agent' AND JSON_TYPE(JSON_EXTRACT(`request_payload`, '$.sequence')) = 'STRING'
      THEN COALESCE(NULLIF(REGEXP_REPLACE(COALESCE(REGEXP_SUBSTR(JSON_UNQUOTE(JSON_EXTRACT(`request_payload`, '$.sequence')),
        '^[[:space:]]*[+-]?[0-9]+'), '0'), '^[[:space:]]*[+-]?0*', ''), ''), '0') ELSE '0' END) VIRTUAL,
  ADD COLUMN `restart_sequence` bigint unsigned GENERATED ALWAYS AS
    (CASE WHEN `action_type` <> 'restart-agent' THEN 0
      WHEN JSON_TYPE(JSON_EXTRACT(`request_payload`, '$.sequence')) = 'STRING' THEN
        CASE WHEN REGEXP_LIKE(JSON_UNQUOTE(JSON_EXTRACT(`request_payload`, '$.sequence')), '^[[:space:]]*-') THEN
          CASE WHEN CHAR_LENGTH(`restart_sequence_digits`) > 19
            OR (CHAR_LENGTH(`restart_sequence_digits`) = 19 AND `restart_sequence_digits` > '9223372036854775808')
            THEN 9223372036854775808 ELSE CAST(CONCAT('-', `restart_sequence_digits`) AS UNSIGNED) END
        ELSE
          CASE WHEN CHAR_LENGTH(`restart_sequence_digits`) > 20
            OR (CHAR_LENGTH(`restart_sequence_digits`) = 20 AND `restart_sequence_digits` > '18446744073709551615')
            THEN 18446744073709551615 ELSE CAST(`restart_sequence_digits` AS UNSIGNED) END END
      WHEN JSON_TYPE(JSON_EXTRACT(`request_payload`, '$.sequence')) = 'DECIMAL' THEN
        CASE WHEN JSON_EXTRACT(`request_payload`, '$.sequence') > 18446744073709551615 THEN 18446744073709551615
          WHEN JSON_EXTRACT(`request_payload`, '$.sequence') < -9223372036854775808 THEN 9223372036854775808
          ELSE CAST(JSON_EXTRACT(`request_payload`, '$.sequence') AS UNSIGNED) END
      WHEN JSON_TYPE(JSON_EXTRACT(`request_payload`, '$.sequence')) = 'DOUBLE' THEN
        CASE WHEN JSON_EXTRACT(`request_payload`, '$.sequence') >= 9223372036854775807e0 THEN 9223372036854775807
          WHEN JSON_EXTRACT(`request_payload`, '$.sequence') <= -9223372036854775808e0 THEN 9223372036854775808
          ELSE CAST(JSON_EXTRACT(`request_payload`, '$.sequence') AS UNSIGNED) END
      WHEN JSON_TYPE(JSON_EXTRACT(`request_payload`, '$.sequence')) IN ('INTEGER', 'BOOLEAN')
        THEN CAST(JSON_EXTRACT(`request_payload`, '$.sequence') AS UNSIGNED)
      ELSE 0 END) VIRTUAL,
  ADD COLUMN `restart_needs_check` tinyint unsigned GENERATED ALWAYS AS
    (CASE WHEN `action_type` = 'restart-agent' AND (`status` NOT IN ('done', 'failed')
      OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`request_payload`, '$.notificationWritten')), '0') <> '1') THEN 1 ELSE 0 END) VIRTUAL,
  ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE `weacon_action_dispatches`
  ADD KEY `idx_restart_latest` (`agent_id`, `action_type`, `restart_pending`, `restart_sequence`, `created_at`, `action_id`),
  ADD KEY `idx_restart_sequence` (`agent_id`, `action_type`, `restart_sequence`),
  ADD KEY `idx_restart_recovery` (`action_type`, `restart_needs_check`, `action_id`),
  ALGORITHM=INPLACE, LOCK=NONE;
