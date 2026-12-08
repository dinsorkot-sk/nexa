import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { TenantHandle } from '@nexa/engine';
import { TENANT_HEADER, UID_HEADER } from '@nexa/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack, type StarterPack } from '../src/engine/packs.service';

const tenant = `pack-requires-packs-${process.pid}`;
let app: INestApplication;
let base: URL;
let handle: TenantHandle;
let admin: number;
let service: PacksService;

function makePack(name: string, requires?: { packs?: string[] }): StarterPack {
  const model = `x_${name}`;
  return parseStarterPack(JSON.stringify({
    name,
    version: '1.0.0',
    title: `${name} fixture`,
    description: 'Pack dependency fixture',
    modules: ['base'],
    ...(requires ? { requires } : {}),
    params: {},
    steps: [
      { model: { name: model } },
      { field: { model, name: 'x_name', type: 'char' } },
    ],
  }), `${name}.json`);
}

async function apply(pack: StarterPack) {
  const response = await fetch(new URL(`/api/packs/${pack.name}/apply`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(admin) },
    body: JSON.stringify({ params: {} }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('NEXA_DB', 'pglite');
  vi.stubEnv('NEXA_DATA_DIR', ':memory:');
  vi.stubEnv('NEXA_TENANTS', tenant);
  vi.stubEnv('NEXA_MODULES', 'base');
  vi.stubEnv('NEXA_DEV_AUTH', '1');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  handle = await app.get(EngineService).tenant(tenant);
  service = app.get(PacksService);
  [admin] = (await handle.env({ uid: 1 }).model('res.users').search([['login', '=', 'admin']])).ids;
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('starter pack requires.packs', () => {
  it('applies a pack without requires normally', async () => {
    const standalone = makePack('req_standalone');
    const load = vi.spyOn(service, 'load').mockResolvedValue(standalone);
    try {
      const res = await apply(standalone);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ created: { models: 1, fields: 1 } });
    } finally { load.mockRestore(); }
  });

  it('rejects a pack when a required pack is missing (including in preflight) without recording version', async () => {
    const child = makePack('req_child_missing', { packs: ['req_missing_dep'] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(child);
    try {
      const res = await apply(child);
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/requires the pack\(s\): req_missing_dep/);

      const env = handle.env({ uid: 1 });
      await expect(
        (service as unknown as {
          preflight: (h: TenantHandle, e: typeof env, p: StarterPack, params: Record<string, number>, m: string) => Promise<void>;
        }).preflight(handle, env, child, {}, 'pack_req_child_missing'),
      ).rejects.toThrow(/requires the pack\(s\): req_missing_dep/);

      const rows = await handle.driver.query({
        text: 'SELECT 1 FROM nx_model WHERE name = $1',
        params: ['x_req_child_missing'],
      });
      expect(rows).toHaveLength(0);
    } finally { load.mockRestore(); }
  });

  it('allows a pack when its required pack is already applied', async () => {
    const basePack = makePack('req_base_dep');
    const childPack = makePack('req_child_ok', { packs: ['req_base_dep'] });
    const load = vi.spyOn(service, 'load').mockImplementation(async (name) => {
      if (name === 'req_base_dep') return basePack;
      if (name === 'req_child_ok') return childPack;
      throw new Error(`Unexpected pack ${name}`);
    });
    try {
      const baseRes = await apply(basePack);
      expect(baseRes.status).toBe(200);
      const childRes = await apply(childPack);
      expect(childRes.status).toBe(200);
      expect(childRes.body).toMatchObject({ created: { models: 1, fields: 1 } });
    } finally { load.mockRestore(); }
  });
});
