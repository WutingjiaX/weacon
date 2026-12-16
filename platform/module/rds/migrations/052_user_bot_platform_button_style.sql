ALTER TABLE `weacon_user_bots`
  ADD COLUMN `group_platform_button_style` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'button'
    AFTER `group_reply_mode`;
