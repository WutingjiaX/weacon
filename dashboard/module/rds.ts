import 'server-only';
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

let pool: mysql.Pool | undefined;
function client() {
  if (pool) return pool;
  const { DASHBOARD_DB_USER: user, DASHBOARD_DB_PASSWORD: password, DASHBOARD_DB_CA_FILE: ca } = process.env;
  if (!user || !password) throw new Error('Provide dedicated read-only dashboard database credentials');
  const port = Number(process.env.DASHBOARD_DB_PORT ?? 3306);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('Invalid DASHBOARD_DB_PORT');
  pool = mysql.createPool({
    host: process.env.DASHBOARD_DB_HOST ?? '127.0.0.1', port, user, password,
    database: process.env.DASHBOARD_DB_DATABASE ?? 'weacon',
    allowPublicKeyRetrieval: process.env.DASHBOARD_DB_ALLOW_PUBLIC_KEY_RETRIEVAL === '1',
    ...(ca ? { ssl: { ca: readFileSync(ca, 'utf8'), rejectUnauthorized: true } } : {}),
    timezone: 'Z', connectionLimit: 6, multipleStatements: false,
  });
  // The driver timezone only controls serialization. MySQL NOW() and column
  // defaults also need UTC, including on hosts in a different time zone.
  pool.on('connection', connection => { void connection.query("SET time_zone = '+00:00'"); });
  return pool;
}

export async function selectRows<T extends object>(sql: string, replacements: unknown[] = []): Promise<T[]> {
  if (!/^\s*select\b/i.test(sql) || /;\s*\S/.test(sql)) {
    throw new Error('Dashboard only accepts one SELECT statement');
  }
  const [rows] = await client().query(sql, replacements);
  return rows as T[];
}
