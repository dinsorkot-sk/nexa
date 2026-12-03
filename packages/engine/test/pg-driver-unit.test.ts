import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolConfig } from 'pg';

type FakePoolState = { options: PoolConfig; ended: boolean };

const pgMock = { pools: [] as FakePoolState[], query: vi.fn() };

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  class FakeClient {
    releasedWith?: Error;
    on() { return this; }
    removeListener() { return this; }
    query(sql: string, params: unknown[] = []) { return pgMock.query(sql, params, this); }
    release(error?: Error) { this.releasedWith = error; }
  }
  class FakePool {
    options: PoolConfig;
    ended = false;
    constructor(options: PoolConfig) { this.options = options; pgMock.pools.push(this); }
    on() { return this; }
    query(sql: string, params: unknown[] = []) { return pgMock.query(sql, params, this); }
    async connect() { return new FakeClient(); }
    async end() { this.ended = true; }
  }
  return { ...actual, Pool: FakePool, Client: FakeClient };
});

let api: typeof import('../src/index.js');

describe('PgDriver unit behavior with a fake pg pool', () => {
  beforeAll(async () => { api = await import('../src/index.js'); });

  beforeEach(() => {
    pgMock.pools.length = 0;
    pgMock.query.mockReset();
    pgMock.query.mockResolvedValue({ rows: [] });
  });

  it('opens with UTC session options and pins commit queries to one transaction client', async () => {
    const driver = await api.PgDriver.open({ connectionString: 'postgres://user@db.test/postgres' });
    expect(pgMock.pools[0].options.options).toBe('-c TimeZone=UTC');
    expect(pgMock.pools[0].options.max).toBe(10);

    await expect(driver.transaction(async (tx) => {
      expect(driver.inTransaction).toBe(true);
      await tx.query({ text: 'SELECT $1::text AS value', params: ['inside'] });
      return 'committed';
    })).resolves.toBe('committed');
    expect(pgMock.query.mock.calls.map(([sql]) => sql)).toContain('BEGIN');
    expect(pgMock.query.mock.calls.map(([sql]) => sql)).toContain('COMMIT');
    expect(driver.inTransaction).toBe(false);
    await driver.close();
  });

  it('rolls back a rejected callback and closes a pool when initial connectivity fails', async () => {
    const driver = await api.PgDriver.open({ connectionString: 'postgres://user@db.test/postgres', max: 2 });
    const failure = new Error('callback failed');
    await expect(driver.transaction(async () => { throw failure; })).rejects.toBe(failure);
    expect(pgMock.query.mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
    await driver.close();

    const connectFailure = new Error('server unavailable');
    pgMock.query.mockRejectedValueOnce(connectFailure);
    await expect(api.PgDriver.open({ connectionString: 'postgres://user@db.test/postgres' })).rejects.toBe(connectFailure);
    expect(pgMock.pools.at(-1).ended).toBe(true);
  });
});
