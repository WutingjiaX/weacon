CREATE TABLE IF NOT EXISTS `weacon_lark_user_email_cache` (
  `directory_key` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `user_id` varchar(128) COLLATE utf8mb4_bin NOT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `verified_at` datetime(3) NOT NULL,
  PRIMARY KEY (`directory_key`, `user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
