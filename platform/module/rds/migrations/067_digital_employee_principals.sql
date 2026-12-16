-- Identity rows serialize additions across owners without changing legacy grant rows.
-- Deploy all delegation consumers before applying this optional activation migration.
CREATE TABLE `weacon_digital_employee_principals` (
  `feishu_user_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  PRIMARY KEY (`feishu_user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `weacon_user_digital_employees`
  ADD KEY `idx_digital_employee_identity` (`feishu_user_id`, `revoked_at`);
