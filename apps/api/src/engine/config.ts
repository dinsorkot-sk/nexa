import 'dotenv/config';
import { resolve } from 'node:path';

export interface EngineConfig {
  /** database backend: embedded PGlite (one data dir per tenant) or a PostgreSQL server (one database per tenant) */
  db: 'pglite' | 'postgres';
  /** PostgreSQL admin connection string (db = 'postgres' only); tenant databases are created through it */
  pgUrl: string | null;
  /** null = in-memory databases (tests); PGlite only */
  dataDir: string | null;
  /** directory for platform-tenants.json; defaults to dataDir, or null when in-memory */
  registryDir: string | null;
  tenants: ReadonlySet<string>;
  modules: string[];
  devAuth: boolean;
  portalModels: ReadonlySet<string>;
  /** scheduler worker tick in ms (NEXA_SCHEDULER=1); null = the API runs no scheduler */
  schedulerIntervalMs: number | null;
  /** Age of transient records before scheduler cleanup; null preserves manual vacuum only. */
  transientRetentionMs: number | null;
}

const list = (v: string | undefined, fallback: string): string[] =>
  (v ?? fallback).split(',').map((s) => s.trim()).filter(Boolean);

export function loadEngineConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const dir = env.NEXA_DATA_DIR ?? './data';
  const dataDir = dir === ':memory:' ? null : resolve(dir);
  const rawRegistryDir = env.NEXA_REGISTRY_DIR?.trim();
  const registryDir = rawRegistryDir ? (rawRegistryDir === ':memory:' ? null : resolve(rawRegistryDir)) : dataDir;
  const db = env.NEXA_DB?.trim() || 'pglite';
  if (db !== 'pglite' && db !== 'postgres') throw new Error(`NEXA_DB must be 'pglite' or 'postgres', got '${db}'`);
  let pgUrl: string | null = null;
  if (db === 'postgres') {
    const raw = env.NEXA_PG_URL?.trim();
    if (!raw) throw new Error('NEXA_PG_URL is required when NEXA_DB=postgres');
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error('NEXA_PG_URL is not a valid URL');
    }
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error('NEXA_PG_URL must start with postgres:// or postgresql://');
    pgUrl = raw;
  }
  return {
    db,
    pgUrl,
    dataDir,
    registryDir,
    tenants: new Set(list(env.NEXA_TENANTS, 'dev')),
    modules: list(env.NEXA_MODULES, 'base'),
    devAuth: env.NEXA_DEV_AUTH === '1' && env.NODE_ENV !== 'production',
    portalModels: new Set(list(env.NEXA_PORTAL_MODELS, '')),
    schedulerIntervalMs: schedulerInterval(env),
    transientRetentionMs: transientRetention(env),
  };
}

function transientRetention(env: NodeJS.ProcessEnv): number | null {
  const raw = env.NEXA_TRANSIENT_RETENTION_SECONDS?.trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 31_536_000) {
    throw new Error('NEXA_TRANSIENT_RETENTION_SECONDS must be an integer between 1 and 31536000');
  }
  return seconds * 1000;
}

function schedulerInterval(env: NodeJS.ProcessEnv): number | null {
  const enabled = env.NEXA_SCHEDULER?.trim();
  if (!enabled || enabled === '0') return null;
  if (enabled !== '1') throw new Error(`NEXA_SCHEDULER must be '0' or '1', got '${enabled}'`);
  const raw = env.NEXA_SCHEDULER_INTERVAL_MS?.trim() || '60000';
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms < 100 || ms > 3_600_000) throw new Error('NEXA_SCHEDULER_INTERVAL_MS must be an integer between 100 and 3600000');
  return ms;
}
