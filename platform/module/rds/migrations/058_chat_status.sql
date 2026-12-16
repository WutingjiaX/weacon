-- Business workflow status only. Historical chats intentionally remain NULL.
-- New Platform writers explicitly set in_progress; old writers remain compatible.
ALTER TABLE `weacon_task_chats`
  ADD COLUMN `status` varchar(32) DEFAULT NULL;
