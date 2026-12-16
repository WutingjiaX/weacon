CREATE TABLE `weacon_chat_message_deliveries` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `owner_sso_id` varchar(255) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `task_id` varchar(64) NOT NULL,
  `message_id` varchar(128) NOT NULL,
  `run_id` varchar(128) NOT NULL,
  `payload_hash` varchar(128) NOT NULL,
  `source_queue_id` varchar(128) DEFAULT NULL,
  `resource_ids_json` json NOT NULL,
  `attempt_id` varchar(36) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'pending',
  `last_error` varchar(1024) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_chat_message_delivery` (`chat_id`, `message_id`),
  KEY `idx_delivery_unsettled` (`status`, `updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
