import 'server-only';

import { executeWeacon } from '../rds';
import { backgroundLogs } from '../diagnostics/background-logs';
import { sanitizeLogData } from '../diagnostics/log-data';

const MAX_STORED_CHARS = 200_000;
const RETENTION_DAYS = 14;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const SENSITIVE_KEYS = /authorization|cookie|token|secret|signature|password|api[-_]?key|credential|session/i;
const CLEANUP_KEY = Symbol.for('weacon.webhook-audit-last-cleanup');

type AuditGlobal = typeof globalThis & { [CLEANUP_KEY]?: number };
const auditGlobal = globalThis as AuditGlobal;

function redactString(value: string): string {
  return value.replace(
    /(["']?(?:authorization|cookie|token|secret|signature|password|api[-_]?key|credential|session)["']?\s*[:=]\s*["']?)[^"'&,\s}]+/gi,
    '$1[REDACTED]',
  );
}

function truncate(value: string): string {
  return value.length <= MAX_STORED_CHARS
    ? value
    : `${value.slice(0, MAX_STORED_CHARS)}\n...[truncated ${value.length - MAX_STORED_CHARS} chars]`;
}


function serialize(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return truncate(redactString(value));
  try {
    return truncate(JSON.stringify(sanitizeLogData(value, SENSITIVE_KEYS)));
  } catch {
    return truncate(String(value));
  }
}

function safeHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries([...headers.entries()].map(([key, value]) => [
    key,
    SENSITIVE_KEYS.test(key) ? '[REDACTED]' : value,
  ]));
}

function queryValues(searchParams: URLSearchParams): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of searchParams) {
    const existing = result[key];
    result[key] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
  }
  return result;
}

export interface WebhookAuditResult {
  status: number;
  responseBody: unknown;
  requestBody?: unknown;
  error?: unknown;
}

async function writeWebhookAudit(
  webhookName: string,
  req: Request,
  result: WebhookAuditResult,
  durationMs: number,
): Promise<void> {
  const url = new URL(req.url);
  const error = result.error;
  const responseError = result.status >= 400 && result.responseBody && typeof result.responseBody === 'object'
    ? (result.responseBody as { error?: unknown }).error
    : undefined;
  const errorMessage = error instanceof Error
    ? error.message
    : error
      ? String(error)
      : typeof responseError === 'string'
        ? responseError
        : null;
  const errorStack = error instanceof Error ? error.stack ?? null : null;
  await executeWeacon(
    `INSERT INTO weacon_webhook_logs
      (webhook_name, request_method, request_url, request_query, request_headers, request_body,
       response_status, response_body, error_message, error_stack, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      webhookName,
      req.method,
      truncate(url.pathname),
      serialize(queryValues(url.searchParams)),
      serialize(safeHeaders(req.headers)),
      serialize(result.requestBody),
      result.status,
      serialize(result.responseBody),
      errorMessage ? truncate(errorMessage) : null,
      errorStack ? truncate(errorStack) : null,
      durationMs,
    ],
  );
  const now = Date.now();
  if (!auditGlobal[CLEANUP_KEY] || now - auditGlobal[CLEANUP_KEY] >= CLEANUP_INTERVAL_MS) {
    auditGlobal[CLEANUP_KEY] = now;
    await executeWeacon(
      `DELETE FROM weacon_webhook_logs
        WHERE created_at < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? DAY)`,
      [RETENTION_DAYS],
    );
  }
}

/** Schedule diagnostics after the response path, including redaction/serialization. */
export function recordWebhookAudit(webhookName: string, req: Request, startedAt: number, result: WebhookAuditResult): void {
  const durationMs = Math.max(0, Date.now() - startedAt);
  backgroundLogs.enqueue(() => writeWebhookAudit(webhookName, req, result, durationMs));
}
