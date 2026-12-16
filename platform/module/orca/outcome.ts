// The same derived outcome is used for CLI receipts, approvals and requirement history.
// A lost lease is never eligible for a second native send.
export const outcomeSql = `CASE
  WHEN j.finished_at IS NULL AND j.status = 'queued' AND (r.grant_id IS NULL OR r.grant_id <> j.grant_id
    OR j.created_at < UTC_TIMESTAMP(3) - INTERVAL 24 HOUR) THEN 'failed'
  WHEN j.finished_at IS NULL AND (j.lease_until <= UTC_TIMESTAMP(3) OR r.grant_id IS NULL OR r.grant_id <> j.grant_id)
    THEN IF(j.message_id IS NULL, 'unknown', 'no_reply')
  ELSE j.status END`;
