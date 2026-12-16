-- Optional expansion. Enable writes only after all execution consumers understand local-chat/local.
-- No existing table or managed workspace is changed by this migration.
CREATE TABLE `weacon_local_folders` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `folder_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_bin NOT NULL,
  `agent_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `display_name` varchar(255) COLLATE utf8mb4_bin NOT NULL,
  `cwd_absolute` text COLLATE utf8mb4_bin NOT NULL,
  `cwd_key` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_local_folder_id` (`folder_id`),
  UNIQUE KEY `uk_local_folder_identity` (`owner_sso_id`, `agent_id`, `cwd_key`),
  KEY `idx_local_folder_owner_page` (`owner_sso_id`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE `weacon_local_task_bindings` (
  `task_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `folder_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `branch_kind` varchar(16) COLLATE utf8mb4_bin NOT NULL,
  `branch_name` varchar(255) COLLATE utf8mb4_bin NOT NULL,
  `branch_identity` varchar(255) COLLATE utf8mb4_bin NOT NULL,
  `branch_key` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `hidden_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`task_id`),
  UNIQUE KEY `uk_local_task_branch` (`folder_id`, `branch_kind`, `branch_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE `weacon_local_chat_bindings` (
  `chat_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `task_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `folder_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `owner_sso_id` varchar(128) COLLATE utf8mb4_bin NOT NULL,
  `agent_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `provider` varchar(32) COLLATE utf8mb4_bin NOT NULL,
  `provider_home_key` varchar(128) COLLATE utf8mb4_bin NOT NULL,
  `native_session_id` varchar(128) COLLATE utf8mb4_bin NOT NULL,
  `session_key` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `locator_id` varchar(128) COLLATE utf8mb4_bin NOT NULL,
  `initial_cwd` text COLLATE utf8mb4_bin NOT NULL,
  `latest_cwd` text COLLATE utf8mb4_bin NOT NULL,
  `initial_branch` varchar(255) COLLATE utf8mb4_bin NOT NULL,
  `latest_branch` varchar(255) COLLATE utf8mb4_bin NOT NULL,
  `binding_generation` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `last_sequence` bigint unsigned NOT NULL DEFAULT 0,
  `runtime_state` varchar(16) COLLATE utf8mb4_bin NOT NULL DEFAULT 'unknown',
  `hidden_at` datetime(3) DEFAULT NULL,
  `last_seen_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`chat_id`),
  UNIQUE KEY `uk_local_native_session` (`session_key`),
  KEY `idx_local_chat_task` (`task_id`, `hidden_at`),
  KEY `idx_local_chat_agent` (`agent_id`, `owner_sso_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE `weacon_local_chat_receipts` (
  `event_key` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `session_key` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `payload_key` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `chat_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `accepted_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`event_key`),
  KEY `idx_local_receipt_expiry` (`accepted_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
