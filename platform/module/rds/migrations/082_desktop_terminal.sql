CREATE TABLE `weacon_desktop_logins` (
  `state_hash` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `environment` VARCHAR(512) NOT NULL,
  `challenge` CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `browser_hash` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `code_hash` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `identity_json` TEXT DEFAULT NULL,
  `expires_at` DATETIME(3) NOT NULL,
  `code_expires_at` DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (`state_hash`),
  KEY `idx_desktop_login_expiry` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Keep the legacy folder association and old writers unchanged.
ALTER TABLE `weacon_local_chat_bindings`
  ADD COLUMN `desktop_mounted` tinyint(1) NOT NULL DEFAULT 0;

CREATE TABLE `weacon_desktop_terminal_launches` (
  `launch_key` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `request_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `task_id` varchar(64) NOT NULL,
  `owner_sso_id` varchar(128) NOT NULL,
  `agent_id` varchar(64) NOT NULL,
  `binding_generation` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `provider` varchar(32) NOT NULL,
  `repo` varchar(255) DEFAULT NULL,
  `resume_chat_id` varchar(64) DEFAULT NULL,
  `chat_id` varchar(64) DEFAULT NULL,
  `session_key` char(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `phase` varchar(24) NOT NULL DEFAULT 'authorized',
  `error` varchar(100) DEFAULT NULL,
  `expires_at` datetime(3) NOT NULL,
  `terminal_closed_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`launch_key`),
  UNIQUE KEY `uk_desktop_terminal_request` (`owner_sso_id`, `agent_id`, `binding_generation`, `request_id`),
  KEY `idx_desktop_terminal_task` (`task_id`, `phase`, `terminal_closed_at`),
  KEY `idx_desktop_terminal_expiry` (`phase`, `expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE `weacon_desktop_device_links` (
  `agent_id` varchar(64) NOT NULL,
  `owner_sso_id` varchar(128) NOT NULL,
  `request_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `key_value` varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `agent_version` varchar(40) NOT NULL,
  `expires_at` datetime(3) NOT NULL,
  `consumed_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`agent_id`),
  UNIQUE KEY `uk_desktop_device_key` (`key_value`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
