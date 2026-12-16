ALTER TABLE `weacon_user_bots`
  ADD COLUMN `allow_cross_team_group_mentions` tinyint(1) NOT NULL DEFAULT 0
    AFTER `allow_group_mentions_from_others`;
