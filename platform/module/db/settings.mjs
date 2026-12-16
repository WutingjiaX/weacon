import { readFileSync } from "node:fs";

// Use exactly the same database in the migration command and the application.
export function databaseSettings(env = process.env) {
  if (env.WEACON_DATABASE_MODE && env.WEACON_DATABASE_MODE !== 'local') {
    throw new Error('Self-hosted Weacon requires a dedicated MySQL database (WEACON_DATABASE_MODE=local)');
  }
  const port = Number(env.WEACON_DB_PORT ?? 3306);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid WEACON_DB_PORT');
  if (!env.WEACON_DB_PASSWORD) throw new Error('Set WEACON_DB_PASSWORD before starting Weacon');
  return {
    host: env.WEACON_DB_HOST ?? '127.0.0.1',
    port,
    allowPublicKeyRetrieval: env.WEACON_DB_ALLOW_PUBLIC_KEY_RETRIEVAL === "1",
    ...(env.WEACON_DB_CA_FILE ? { ssl: { ca: readFileSync(env.WEACON_DB_CA_FILE, "utf8"), rejectUnauthorized: true } } : {}),
    user: env.WEACON_DB_USER ?? 'weacon',
    password: env.WEACON_DB_PASSWORD,
    database: env.WEACON_DB_DATABASE ?? 'weacon',
  };
}
