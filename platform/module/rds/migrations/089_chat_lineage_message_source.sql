ALTER TABLE `weacon_chat_message_attributions`
  ADD KEY `idx_chat_lineage_source` (`source_chat_id`, `chat_id`);

CREATE TABLE IF NOT EXISTS `weacon_orca_connectors` (
  `id` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `team_id` bigint unsigned NOT NULL,
  `owner_member_id` bigint unsigned NOT NULL,
  `expires_at` datetime(3) DEFAULT NULL,
  `worker_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `bot_name` varchar(128) DEFAULT NULL,
  `device` varchar(128) DEFAULT NULL,
  `last_seen_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_orca_worker` (`worker_hash`),
  UNIQUE KEY `uk_orca_owner_bot` (`owner_member_id`, `device`, `bot_name`),
  KEY `idx_orca_team` (`team_id`, `last_seen_at`),
  CONSTRAINT `fk_orca_member` FOREIGN KEY (`owner_member_id`) REFERENCES `weacon_team_members` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A registration alone does not authorize execution. The plug-in pins a local
-- workspace to a new grant each time its owner enables dispatch.
CREATE TABLE IF NOT EXISTS `weacon_orca_receivers` (
  `connector_id` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `grant_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `last_poll_at` datetime(3) NOT NULL,
  PRIMARY KEY (`connector_id`),
  CONSTRAINT `fk_orca_receiver` FOREIGN KEY (`connector_id`) REFERENCES `weacon_orca_connectors` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Preserve approved conversation history independently of a device reconnect.
CREATE TABLE IF NOT EXISTS `weacon_orca_jobs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `approval_id` char(36) NOT NULL,
  `conversation_id` char(36) NOT NULL,
  `team_id` bigint unsigned NOT NULL,
  `requirement_id` bigint unsigned DEFAULT NULL,
  `connector_id` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `grant_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `owner_sso_id` varchar(128) NOT NULL,
  `actor_sso_id` varchar(128) NOT NULL,
  `source_json` json NOT NULL,
  `bot_name` varchar(128) NOT NULL,
  `device` varchar(128) NOT NULL,
  `instruction` text NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'queued',
  `lease_id` char(36) DEFAULT NULL,
  `lease_until` datetime(3) DEFAULT NULL,
  `message_id` varchar(512) DEFAULT NULL,
  `session_id` varchar(255) DEFAULT NULL,
  `reply` mediumtext DEFAULT NULL,
  `result_code` varchar(64) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `finished_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_orca_approval` (`approval_id`),
  KEY `idx_orca_queue` (`connector_id`, `finished_at`, `id`),
  KEY `idx_orca_requirement` (`team_id`, `requirement_id`, `conversation_id`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
