/** Online status for DevBox queries using the `a` table alias. */
export const devboxStatusSql = `CASE
  WHEN a.device_type = 'local' AND a.transport_mode <> 'reverse-ws'
    THEN IF(a.connection_status = 'connected'
      AND TIMESTAMPDIFF(SECOND, a.last_connected_at, CURRENT_TIMESTAMP) <= 300, 'online', 'offline')
  WHEN TIMESTAMPDIFF(SECOND, a.last_report_at, CURRENT_TIMESTAMP) <= 300 THEN 'online'
  ELSE 'offline' END`;
