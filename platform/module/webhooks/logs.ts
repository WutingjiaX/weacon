import 'server-only';

import { queryWeaconRows, queryOneWeaconRow } from '../rds';

export interface WebhookLogSummary {
  id: number;
  webhook_name: string;
  request_method: string;
  request_url: string;
  response_status: number;
  error_message: string | null;
  duration_ms: number;
  created_at: string;
}

export interface WebhookLog extends WebhookLogSummary {
  request_query: string | null;
  request_headers: string | null;
  request_body: string | null;
  response_body: string | null;
  error_stack: string | null;
}

export interface WebhookLogPage {
  items: WebhookLogSummary[];
  total: number;
  page: number;
  pageSize: number;
}

interface CountRow { total: number }

export async function listWebhookLogs(input: {
  page: number;
  pageSize: number;
  webhookName?: string;
  outcome?: 'success' | 'error';
  keyword?: string;
  from?: Date;
  to?: Date;
}): Promise<WebhookLogPage> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (input.webhookName) {
    conditions.push('webhook_name = ?');
    params.push(input.webhookName);
  }
  if (input.outcome === 'success') conditions.push('response_status < 400');
  if (input.outcome === 'error') conditions.push('response_status >= 400');
  if (input.keyword) {
    conditions.push('(request_url LIKE ? OR error_message LIKE ?)');
    const pattern = `%${input.keyword}%`;
    params.push(pattern, pattern);
  }
  if (input.from) {
    conditions.push('created_at >= ?');
    params.push(input.from);
  }
  if (input.to) {
    conditions.push('created_at <= ?');
    params.push(input.to);
  }
  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  const count = await queryOneWeaconRow<CountRow>(`SELECT COUNT(*) AS total FROM weacon_webhook_logs${where}`, params);
  const offset = (input.page - 1) * input.pageSize;
  const items = await queryWeaconRows<WebhookLogSummary>(
    `SELECT id, webhook_name, request_method, request_url, response_status,
            error_message, duration_ms, created_at
       FROM weacon_webhook_logs${where}
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?`,
    [...params, input.pageSize, offset],
  );
  return { items, total: Number(count?.total ?? 0), page: input.page, pageSize: input.pageSize };
}

export async function getWebhookLog(id: number): Promise<WebhookLog | null> {
  return queryOneWeaconRow<WebhookLog>(
    `SELECT id, webhook_name, request_method, request_url, request_query, request_headers, request_body,
            response_status, response_body, error_message, error_stack, duration_ms, created_at
       FROM weacon_webhook_logs
      WHERE id = ?`,
    [id],
  );
}
