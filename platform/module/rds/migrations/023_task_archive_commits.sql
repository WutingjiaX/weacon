ALTER TABLE `weacon_tasks`
  ADD COLUMN `archived_worktree_commits` json DEFAULT NULL AFTER `archived_at`;
