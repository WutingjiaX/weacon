ALTER TABLE `weacon_chat_message_attributions`
  ADD COLUMN `source_chat_id` varchar(64) DEFAULT NULL,
  ADD COLUMN `source_task_id` varchar(64) DEFAULT NULL;
