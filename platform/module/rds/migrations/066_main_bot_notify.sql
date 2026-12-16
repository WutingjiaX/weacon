CREATE TABLE `weacon_agent_notify_requests` (
  `id` varchar(36) NOT NULL,
  `sender_sso_id` varchar(128) NOT NULL,
  `agent_id` varchar(64) NOT NULL,
  `event_id` varchar(36) NOT NULL,
  `request_hash` char(64) NOT NULL,
  `card_json` mediumtext NOT NULL,
  `expires_at` datetime(3) NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_agent_notify_event` (`sender_sso_id`, `event_id`),
  KEY `idx_agent_notify_expiry` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `weacon_agent_notify_deliveries` (
  `id` varchar(36) NOT NULL,
  `request_id` varchar(36) NOT NULL,
  `target_email` varchar(254) NOT NULL,
  `open_id` varchar(128) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'pending',
  `message_id` varchar(128) DEFAULT NULL,
  `attempts` int unsigned NOT NULL DEFAULT 0,
  `next_attempt_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `lease_token` varchar(36) DEFAULT NULL,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `last_error` varchar(1024) DEFAULT NULL,
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_agent_notify_recipient` (`request_id`, `target_email`),
  KEY `idx_agent_notify_pending` (`status`, `next_attempt_at`, `lease_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `weacon_user_digital_employees` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `feishu_user_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `revoked_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_digital_employee_owner` (`owner_sso_id`, `revoked_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_user_bot_messages`
  ADD COLUMN `digital_employee_json` json DEFAULT NULL;

ALTER TABLE `weacon_user_bot_outbox`
  ADD COLUMN `interaction_submitter_json` json DEFAULT NULL;
