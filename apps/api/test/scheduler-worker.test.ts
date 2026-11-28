import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SchedulerService, SUPERUSER_ID } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { loadEngineConfig } from '../src/engine/config';
import { EngineService } from '../src/engine/engine.service';
import { SchedulerWorker } from '../src/engine/scheduler.worker';

describe('scheduler config', () => {
  it('is off unless NEXA_SCHEDULER=1 and validates the interval', () => {
    expect(loadEngineConfig({}).schedulerIntervalMs).toBeNull();
    expect(loadEngineConfig({ NEXA_SCHEDULER: '0' }).schedulerIntervalMs).toBeNull();
    expect(loadEngineConfig({ NEXA_SCHEDULER: '1' }).schedulerIntervalMs).toBe(60_000);
    expect(loadEngineConfig({ NEXA_SCHEDULER: '1', NEXA_SCHEDULER_INTERVAL_MS: '500' }).schedulerIntervalMs).toBe(500);
    expect(() => loadEngineConfig({ NEXA_SCHEDULER: 'yes' })).toThrow(/NEXA_SCHEDULER/);
    expect(() => loadEngineConfig({ NEXA_SCHEDULER: '1', NEXA_SCHEDULER_INTERVAL_MS: '5' })).toThrow(/INTERVAL/);
  });
});

describe('scheduler worker (GAP-CRON-1)', () => {
  let app: INestApplication;
  let engine: EngineService;
  let worker: SchedulerWorker;

  async function job(tenant: string, key: string) {
    const env = (await engine.tenant(tenant)).env({ uid: SUPERUSER_ID });
    const [row] = await (env as unknown as { db: { query<T>(q: { text: string; params: unknown[] }): Promise<T[]> } }).db.query<{ next_run: Date; last_error: string | null }>({
      text: 'SELECT next_run, last_error FROM nx_scheduled_job WHERE key = $1', params: [key],
    });
    return row!;
  }

  async function schedule(tenant: string, key: string, intervalMs: number, userless = false) {
    const env = (await engine.tenant(tenant)).env({ uid: SUPERUSER_ID });
    const [admin] = (await env.model('res.users').search([['login', '=', 'admin']])).ids;
    await new SchedulerService(env).schedule(userless
      ? { key, intervalMs, nextRun: new Date(Date.now() - 1000) }
      : { key, intervalMs, nextRun: new Date(Date.now() - 1000), builtin: 'automation.on_time', userId: admin! });
  }

  beforeAll(async () => {
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', 'alpha,beta');
    vi.stubEnv('NEXA_MODULES', 'base');
    vi.stubEnv('NEXA_SCHEDULER', '1');
    vi.stubEnv('NEXA_SCHEDULER_INTERVAL_MS', '100');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.init();
    engine = app.get(EngineService);
    worker = app.get(SchedulerWorker);
    // open the tenant databases here so their ~5 s start-up each is not counted in a test's timeout
    await engine.tenant('alpha');
    await engine.tenant('beta');
  }, 120_000);

  let closed = false;
  afterAll(async () => {
    if (!closed) await app?.close();
    vi.unstubAllEnvs();
  });

  it('runs due jobs of every configured tenant on its own timer', async () => {
    await schedule('alpha', 'test.alpha_time', 3_600_000);
    await schedule('beta', 'test.beta_time', 3_600_000);
    await vi.waitFor(async () => {
      for (const [tenant, key] of [['alpha', 'test.alpha_time'], ['beta', 'test.beta_time']] as const) {
        const row = await job(tenant, key);
        expect(new Date(row.next_run).getTime()).toBeGreaterThan(Date.now() + 3_000_000);
        expect(row.last_error).toBeNull();
      }
    }, { timeout: 20_000, interval: 100 });
  }, 30_000);

  it('records a failing job and keeps running the others', async () => {
    await schedule('alpha', 'test.no_handler', 3_600_000, true);
    await schedule('alpha', 'test.after_failure', 3_600_000);
    await worker.tick();
    await vi.waitFor(async () => {
      expect((await job('alpha', 'test.no_handler')).last_error).toMatch(/No handler registered/);
      expect(new Date((await job('alpha', 'test.after_failure')).next_run).getTime()).toBeGreaterThan(Date.now() + 3_000_000);
    }, { timeout: 20_000, interval: 100 });
  }, 30_000);

  it('does not overlap passes and stops on shutdown', async () => {
    const own = new SchedulerWorker(engine);
    const first = own.tick();
    expect(own.tick()).toBe(first);
    await first;
    await own.onModuleDestroy();
    await schedule('alpha', 'test.after_stop', 3_600_000);
    await own.tick();
    expect(new Date((await job('alpha', 'test.after_stop')).next_run).getTime()).toBeLessThan(Date.now());
  });

  it('closes the databases only after the worker stopped, and opens no tenant afterwards', async () => {
    await schedule('alpha', 'test.at_close', 3_600_000);
    const errors = vi.spyOn((worker as unknown as { logger: { error: (m: string) => void } }).logger, 'error');
    const runs = vi.spyOn(SchedulerService.prototype, 'runDue');
    const pass = worker.tick();
    await app.close();
    closed = true;
    await pass;
    // the pass ran on open databases: it called runDue and logged no database failure
    expect(runs).toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    runs.mockRestore();
    await expect(engine.tenant('alpha')).rejects.toThrow(/shutting down/);
  });
});
