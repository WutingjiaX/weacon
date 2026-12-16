import 'server-only';
import { databaseSettings } from './settings.mjs';

export interface DbConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  allowPublicKeyRetrieval: boolean;
  ssl?: { ca: string; rejectUnauthorized: boolean };
}

export function getDbConfig(): DbConfig {
  return databaseSettings();
}
