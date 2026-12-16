-- Compatibility bridge: deploy archive-aware readers/writers everywhere before 073.
-- This step alone cannot activate archiving; the original path uniqueness remains.
ALTER TABLE `weacon_local_folders`
  ADD COLUMN `archived_at` datetime(3) DEFAULT NULL;
