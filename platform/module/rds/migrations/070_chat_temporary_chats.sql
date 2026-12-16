-- Optional expansion. Keep migration 069 and its unassigned Task history intact.
-- Each selected main Chat owns one replaceable temporary conversation.
CREATE TABLE `weacon_chat_temporary_chats` (
  `main_chat_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `task_id` varchar(64) COLLATE utf8mb4_bin NOT NULL,
  `chat_id` varchar(64) COLLATE utf8mb4_bin DEFAULT NULL,
  `generation` bigint unsigned NOT NULL DEFAULT 0,
  `state` varchar(24) COLLATE utf8mb4_bin NOT NULL DEFAULT 'ready',
  `reset_request_id` varchar(64) COLLATE utf8mb4_bin DEFAULT NULL,
  `pending_chat_id` varchar(64) COLLATE utf8mb4_bin DEFAULT NULL,
  `pending_provider` varchar(32) COLLATE utf8mb4_bin DEFAULT NULL,
  `last_error` varchar(512) COLLATE utf8mb4_bin DEFAULT NULL,
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`main_chat_id`),
  UNIQUE KEY `uk_chat_temporary_chat` (`chat_id`),
  KEY `idx_chat_temporary_task` (`task_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
