import 'server-only';
import mysql from 'mysql2/promise';
import type { PoolConnection } from 'mysql2/promise';
import { getDbConfig } from './config.ts';

type Pool = ReturnType<typeof mysql.createPool>;

// Pin the pool to globalThis so `next dev` HMR reloads reuse the same pool
// instead of leaking sockets each edit.
const POOL_KEY = Symbol.for('weacon.db.pool');

type GlobalWithPool = typeof globalThis & { [POOL_KEY]?: Pool };
const g = globalThis as GlobalWithPool;

export function getPool(): Pool {
  if (g[POOL_KEY]) return g[POOL_KEY]!;
  const cfg = getDbConfig();
  g[POOL_KEY] = mysql.createPool({
    ...cfg,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    decimalNumbers: true,
    timezone: 'Z',
    namedPlaceholders: true,
  });
  // The driver timezone only controls serialization. MySQL NOW() and column
  // defaults also need UTC, including on hosts in a different time zone.
  g[POOL_KEY].on('connection', connection => { void connection.query("SET time_zone = '+00:00'"); });
  return g[POOL_KEY]!;
}

export async function query<T = any>(sql: string, params?: any[]): Promise<T[]> {
  const [rows] = await getPool().execute(sql, params);
  return rows as T[];
}

export async function queryOne<T = any>(sql: string, params?: any[]): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

export interface ExecuteResult {
  insertId: number;
  affectedRows: number;
}

export async function execute(sql: string, params?: any[]): Promise<ExecuteResult> {
  const [res] = await getPool().execute(sql, params);
  const header = res as { insertId: number; affectedRows: number };
  return { insertId: header.insertId, affectedRows: header.affectedRows };
}

/** Run a callback in one MySQL transaction and always release the connection. */
export async function withTransaction<T>(fn: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const result = await fn(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function ping(): Promise<boolean> {
  try {
    await query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export async function closePool(): Promise<void> {
  if (g[POOL_KEY]) {
    await g[POOL_KEY]!.end();
    delete g[POOL_KEY];
  }
}
