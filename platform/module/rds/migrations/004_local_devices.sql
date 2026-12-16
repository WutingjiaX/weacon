ALTER TABLE `weacon_agents`
  ADD COLUMN `device_type` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'devbox' AFTER `active_chats`,
  ADD COLUMN `transport_mode` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'direct-http' AFTER `device_type`,
  ADD COLUMN `connection_status` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'disconnected' AFTER `transport_mode`,
  ADD COLUMN `last_connected_at` datetime(3) DEFAULT NULL AFTER `connection_status`,
  ADD COLUMN `last_disconnected_at` datetime(3) DEFAULT NULL AFTER `last_connected_at`,
  ADD COLUMN `protocol_version` int NOT NULL DEFAULT '1' AFTER `last_disconnected_at`,
  ADD KEY `idx_agents_device_type` (`device_type`);

ALTER TABLE `weacon_devbox_keys`
  ADD COLUMN `expected_device_type` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'devbox' AFTER `owner_sso_id`;

CREATE TABLE IF NOT EXISTS `weacon_reverse_actions` (
  `delivery_seq` bigint NOT NULL AUTO_INCREMENT,
  `action_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `agent_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `action_type` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `request_payload` json DEFAULT NULL,
  `status` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
  `response_status` int DEFAULT NULL,
  `response_body` json DEFAULT NULL,
  `error` text COLLATE utf8mb4_unicode_ci,
  `attempt_count` int NOT NULL DEFAULT '0',
  `delivered_at` datetime(3) DEFAULT NULL,
  `accepted_at` datetime(3) DEFAULT NULL,
  `expires_at` datetime(3) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`delivery_seq`),
  UNIQUE KEY `uk_reverse_actions_action` (`action_id`),
  KEY `idx_reverse_actions_agent_status` (`agent_id`,`status`,`delivery_seq`),
  KEY `idx_reverse_actions_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
