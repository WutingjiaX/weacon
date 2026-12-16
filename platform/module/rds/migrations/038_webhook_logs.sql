CREATE TABLE `weacon_webhook_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `webhook_name` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `request_method` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL,
  `request_url` varchar(2048) COLLATE utf8mb4_unicode_ci NOT NULL,
  `request_query` mediumtext COLLATE utf8mb4_unicode_ci,
  `request_headers` mediumtext COLLATE utf8mb4_unicode_ci,
  `request_body` mediumtext COLLATE utf8mb4_unicode_ci,
  `response_status` smallint unsigned NOT NULL,
  `response_body` mediumtext COLLATE utf8mb4_unicode_ci,
  `error_message` text COLLATE utf8mb4_unicode_ci,
  `error_stack` mediumtext COLLATE utf8mb4_unicode_ci,
  `duration_ms` int unsigned NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_webhook_logs_created` (`created_at`,`id`),
  KEY `idx_webhook_logs_name_created` (`webhook_name`,`created_at`,`id`),
  KEY `idx_webhook_logs_status_created` (`response_status`,`created_at`,`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
