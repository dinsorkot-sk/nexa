// Issue #22, bug 2: HTTP responses must return a `date` field as 'YYYY-MM-DD', never as an ISO datetime such as
// '2026-03-01T00:00:00.000Z'.
//
// Expected behaviour (existing engine rule, see packages/engine/src/orm/recordset.ts normalize()): a stored date
// is returned as 'YYYY-MM-DD' by read and search_read. The guard tests below pin that and pass today.
//
// Known failure (expected to FAIL until the Implementer fixes it): POST /api/model/:model/read_group with a plain
// date group key (groupBy ['day']) returns the raw driver Date for each group key. JSON serialization then writes it
// as '2026-03-01T00:00:00.000Z'. The leak is in packages/engine/src/orm/recordset.ts readGroup(), where group keys
// are copied from the query row without normalize(). Date-granularity buckets (e.g. 'day:month') are NOT covered by
// this test; their expected wire format is an open question.
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type ModuleManifest, type TenantHandle, writeModuleSecurity } from '@nexa/engine';
import { TENANT_HEADER, UID_HEADER } from '@nexa/shared';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService, MODULES } from '../src/engine/engine.service';

const dtapi: ModuleManifest = {
  name: 'dtapi', version: '1.0.0', depends: ['base'],
  models: [{ name: 'dtapi.item', origin: 'module', fields: { name: { type: 'char' }, day: { type: 'date' } } }],
};

const pgUrl = inject('pgUrl' as never) as string | null | undefined;
const tenant = pgUrl ? `date-field-http-${process.pid}` : 'date-field-http';

let app: INestApplication;
let handle: TenantHandle;
let admin: number;
let base: URL;

const headers = () => ({ 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(admin) });
const post = (path: string, body: unknown) => fetch(new URL(`/api/model/${path}`, base), {
  method: 'POST', headers: headers(), body: JSON.stringify(body),
});

beforeAll(async () => {
  MODULES.push(dtapi);
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('NEXA_DB', pgUrl ? 'postgres' : 'pglite');
  if (pgUrl) vi.stubEnv('NEXA_PG_URL', pgUrl);
  vi.stubEnv('NEXA_DATA_DIR', ':memory:');
  vi.stubEnv('NEXA_TENANTS', tenant);
  vi.stubEnv('NEXA_MODULES', 'base,dtapi');
  vi.stubEnv('NEXA_DEV_AUTH', '1');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  handle = await app.get(EngineService).tenant(tenant);
  await writeModuleSecurity(handle.driver, 'dtapi', [{ model: 'dtapi.item', group: null, perms: { read: true, write: true, create: true, unlink: true } }], []);
  [admin] = (await handle.env({ uid: 1 }).model('res.users').search([['login', '=', 'admin']])).ids;
  await handle.env({ uid: 1 }).model('dtapi.item').create([
    { name: 'a', day: '2026-03-01' },
    { name: 'b', day: '2026-03-01' },
    { name: 'c', day: '2026-03-02' },
  ]);
}, 120_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  const at = MODULES.indexOf(dtapi);
  if (at >= 0) MODULES.splice(at, 1);
});

describe('date fields over HTTP (issue #22)', { timeout: 60_000 }, () => {
  it('guard: read returns a stored date as YYYY-MM-DD', async () => {
    const found = await post('dtapi.item/search_read', { domain: [['name', '=', 'a']], fields: ['day'] });
    expect(found.status, await found.clone().text()).toBe(200);
    const [row] = ((await found.json()) as { records: Array<{ day: unknown }> }).records;
    expect(row!.day).toBe('2026-03-01');
  });

  it('guard: read by id returns a stored date as YYYY-MM-DD', async () => {
    const found = await post('dtapi.item/search_read', { domain: [['name', '=', 'c']], fields: ['id'] });
    const [id] = ((await found.json()) as { records: Array<{ id: number }> }).records.map((r) => r.id);
    const read = await post(`dtapi.item/read`, { ids: [id], fields: ['day'] });
    expect(read.status, await read.clone().text()).toBe(200);
    expect(((await read.json()) as { records: Array<{ day: unknown }> }).records[0]!.day).toBe('2026-03-02');
  });

  it('read_group returns a plain date group key as YYYY-MM-DD, not an ISO datetime', async () => {
    // FAILS TODAY: the group key arrives as '2026-03-01T00:00:00.000Z' (raw driver Date serialized to JSON).
    const response = await post('dtapi.item/read_group', { domain: [], groupBy: ['day'], aggregates: [] });
    expect(response.status, await response.clone().text()).toBe(200);
    const { groups } = (await response.json()) as { groups: Array<{ day: unknown }> };
    expect(groups.map((g) => g.day).sort()).toEqual(['2026-03-01', '2026-03-02']);
  });
});
