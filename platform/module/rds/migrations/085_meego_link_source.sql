-- Existing bindings were created after a successful Meego API lookup.
SET @weacon_meego_source_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'weacon_requirement_meego_links' AND COLUMN_NAME = 'source_kind'),
  'SELECT 1',
  'ALTER TABLE `weacon_requirement_meego_links` ADD COLUMN `source_kind` varchar(16) NOT NULL DEFAULT ''api'''
);
PREPARE weacon_meego_source_stmt FROM @weacon_meego_source_ddl;
EXECUTE weacon_meego_source_stmt;
DEALLOCATE PREPARE weacon_meego_source_stmt;
