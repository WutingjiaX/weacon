ALTER TABLE `weacon_task_chats`
  ADD COLUMN `allow_shared_continue` tinyint(1) NOT NULL DEFAULT 0;

CREATE TABLE `weacon_chat_message_attributions` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `chat_id` varchar(64) NOT NULL,
  `message_id` varchar(80) NOT NULL,
  `actor_sso_id` varchar(255) NOT NULL,
  `source` varchar(16) NOT NULL,
  `action_id` varchar(80) DEFAULT NULL,
  `native_message_id` varchar(255) DEFAULT NULL,
  `native_turn_id` varchar(255) DEFAULT NULL,
  `payload_hash` char(64) NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_chat_message_actor` (`chat_id`, `message_id`),
  KEY `idx_chat_actor_native` (`chat_id`, `native_message_id`),
  KEY `idx_chat_actor_action` (`chat_id`, `action_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `weacon_chat_operation_requests` (
  `request_key` char(64) NOT NULL,
  `actor_sso_id` varchar(255) NOT NULL,
  `request_id` char(36) NOT NULL,
  `agent_id` varchar(64) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `operation` varchar(32) NOT NULL,
  `input_hash` char(64) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'pending',
  `http_status` int DEFAULT NULL,
  `result_json` json DEFAULT NULL,
  `action_id` varchar(80) DEFAULT NULL,
  `message_id` varchar(64) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`request_key`),
  UNIQUE KEY `uk_chat_operation_request` (`actor_sso_id`, `request_id`),
  KEY `idx_chat_operation_chat` (`chat_id`, `created_at`),
  KEY `idx_chat_operation_action` (`action_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
