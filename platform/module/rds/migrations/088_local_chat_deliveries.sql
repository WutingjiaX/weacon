-- One receipt per native completion and owner, independent of /upsert event IDs.
CREATE TABLE `weacon_local_chat_deliveries` (
  `push_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `owner_sso_id` varchar(128) NOT NULL,
  `lease_token` char(36) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `lease_until` datetime(3) DEFAULT NULL,
  `message_id` varchar(128) DEFAULT NULL,
  `operator_open_id` varchar(128) DEFAULT NULL,
  `fallback` tinyint unsigned NOT NULL DEFAULT 0,
  `settled_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`push_id`, `owner_sso_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
