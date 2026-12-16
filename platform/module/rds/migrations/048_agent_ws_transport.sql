CREATE TABLE IF NOT EXISTS `weacon_ws_connections` (
  `agent_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `connection_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `instance_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `gateway_node_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `protocol_version` int NOT NULL DEFAULT '1',
  `status` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'connected',
  `connected_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `last_heartbeat_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `disconnected_at` datetime(3) DEFAULT NULL,
  `disconnect_reason` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`agent_id`),
  UNIQUE KEY `uk_ws_connections_connection` (`connection_id`),
  KEY `idx_ws_connections_lease` (`status`,`last_heartbeat_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_ws_actions` (
  `delivery_seq` bigint NOT NULL AUTO_INCREMENT,
  `action_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `agent_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `action_type` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `request_payload` json DEFAULT NULL,
  `status` varchar(24) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
  `response_status` int DEFAULT NULL,
  `response_body` json DEFAULT NULL,
  `error` text COLLATE utf8mb4_unicode_ci,
  `delivery_attempts` int NOT NULL DEFAULT '0',
  `delivered_at` datetime(3) DEFAULT NULL,
  `accepted_at` datetime(3) DEFAULT NULL,
  `started_at` datetime(3) DEFAULT NULL,
  `completed_at` datetime(3) DEFAULT NULL,
  `expires_at` datetime(3) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`delivery_seq`),
  UNIQUE KEY `uk_ws_actions_action` (`action_id`),
  KEY `idx_ws_actions_agent_status` (`agent_id`,`status`,`delivery_seq`),
  KEY `idx_ws_actions_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `weacon_ws_events` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `event_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `agent_id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `action_id` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `event_type` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `event_payload` json DEFAULT NULL,
  `received_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `processed_at` datetime(3) DEFAULT NULL,
  `process_error` text COLLATE utf8mb4_unicode_ci,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ws_events_event` (`event_id`),
  KEY `idx_ws_events_agent_received` (`agent_id`,`received_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
