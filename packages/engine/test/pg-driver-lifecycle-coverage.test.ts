import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type TypeParsers = { getTypeParser: (oid: number, format?: 'text' | 'binary') => (value: string) => unknown };
type FakeClientRef = {
  emit: (name: string, ...args: unknown[]) => boolean;
  query: (sql: string, params?: unknown[]) => Promise<unknown>;
  end: () => Promise<void>;
};

const pgMock = vi.hoisted(() => ({
  pools: [] as Array<{ options: { types: TypeParsers }; ended: boolean }>,
  clients: [] as FakeClientRef[],
  query: vi.fn(),
  connect: vi.fn(),
  end: vi.fn(),
}));

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  class FakeClient {
    private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    types: TypeParsers | undefined;
    constructor(config?: { types?: TypeParsers }) { this.types = config?.types; pgMock.clients.push(this); }
    on(name: string, handler: (...args: unknown[]) => void) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]); return this; }
    removeListener(name: string, handler: (...args: unknown[]) => void) { this.handlers.set(name, (this.handlers.get(name) ?? []).filter((candidate) => candidate !== handler)); return this; }
    emit(name: string, ...args: unknown[]) { for (const handler of this.handlers.get(name) ?? []) handler(...args); return true; }
    removeAllListeners(name: string) { this.handlers.delete(name); return this; }
    async connect() { return pgMock.connect(this); }
    async query(sql: string, params: unknown[] = []) { return pgMock.query(sql, params, this, this.types); }
    async end() { return pgMock.end(this); }
  }
  class FakePool {
    options: { types: TypeParsers };
    ended = false;
    constructor(options: { types: TypeParsers }) { this.options = options; pgMock.pools.push(this); }
    on() { return this; }
    async query(sql: string, params: unknown[] = []) { return pgMock.query(sql, params, this, this.options.types); }
    async connect() { return new FakeClient(this.options); }
    async end() { this.ended = true; return pgMock.end(this); }
  }
  return { ...actual, Pool: FakePool, Client: FakeClient };
});

let PgDriver: (typeof import('../src/index.js'))['PgDriver'];

describe('PgDriver lifecycle and parser paths through public APIs', () => {
  beforeAll(async () => { ({ PgDriver } = await import('../src/index.js')); });

  beforeEach(() => {
    pgMock.pools.length = 0;
    pgMock.clients.length = 0;
    pgMock.query.mockReset().mockResolvedValue({ rows: [] });
    pgMock.connect.mockReset().mockResolvedValue(undefined);
    pgMock.end.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => { vi.useRealTimers(); });

  async function open(options: Record<string, unknown> = {}) {
    return PgDriver.open({ connectionString: 'postgres://user@db.test/postgres', ...options });
  }

  it('uses configured parsers for safe/large int8 values and nested nullable arrays', async () => {
    pgMock.query.mockImplementation(async (sql: string, _params: unknown[], _target: unknown, types: TypeParsers) => {
      if (sql === 'SELECT parser probes') {
        return { rows: [{ safe: types.getTypeParser(20, 'text')('42'), large: types.getTypeParser(20, 'text')('9007199254740992'), nested: types.getTypeParser(1016, 'text')('{{1,NULL},{2,3}}') }] };
      }
      return { rows: [] };
    });
    const driver = await open();
    await expect(driver.query({ text: 'SELECT parser probes', params: [] })).resolves.toEqual([
      { safe: 42, large: 9007199254740992n, nested: [[1, null], [2, 3]] },
    ]);
    await driver.close();
  });

  it('listens only to its channel, reconnects after a dropped connection, and stops cleanly', async () => {
    vi.useFakeTimers();
    const payloads: string[] = [];
    const reconnect = vi.fn();
    const driver = await open();
    const stop = await driver.listen('engine_events', (payload: string) => payloads.push(payload), { onReconnect: reconnect });
    const first = pgMock.clients[0]!;
    first.emit('notification', { channel: 'other', payload: 'ignored' });
    first.emit('notification', { channel: 'engine_events', payload: 'one' });
    first.emit('error', new Error('socket lost'));
    expect(payloads).toEqual(['one']);

    await vi.advanceTimersByTimeAsync(100);
    expect(pgMock.clients).toHaveLength(2);
    const second = pgMock.clients[1]!;
    expect(reconnect).toHaveBeenCalledOnce();
    second.emit('notification', { channel: 'engine_events' });
    expect(payloads).toEqual(['one', '']);

    await stop();
    await driver.close();
    expect(pgMock.end).toHaveBeenCalledWith(second);
    await expect(driver.listen('Bad-Channel', () => undefined)).rejects.toThrow(/Invalid channel/);
  });

  it('retries failed reconnect attempts and does not reconnect once stopped', async () => {
    vi.useFakeTimers();
    const driver = await open();
    const stop = await driver.listen('retry_chan', () => undefined);
    pgMock.connect.mockRejectedValueOnce(new Error('temporary connect failure'));
    pgMock.clients[0]!.emit('end');
    await vi.advanceTimersByTimeAsync(100);
    expect(pgMock.clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(pgMock.clients).toHaveLength(3);
    await stop();
    pgMock.clients[2]!.emit('error', new Error('late socket event'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pgMock.clients).toHaveLength(3);
    await driver.close();
  });

  it('re-enters a schema lock without another connection and releases it after the callback', async () => {
    const driver = await open({ schemaLockTimeoutMs: 1234.9 });
    let nested = false;
    await expect(driver.withSchemaLock(async () => {
      await driver.withSchemaLock(async () => { nested = true; });
      return 'locked';
    })).resolves.toBe('locked');
    expect(nested).toBe(true);
    expect(pgMock.clients).toHaveLength(1);
    expect(pgMock.query).toHaveBeenCalledWith('SELECT set_config(\'lock_timeout\', $1, false)', ['1234ms'], expect.anything(), expect.anything());
    expect(pgMock.query.mock.calls.map(([sql]) => sql)).toContain('SELECT pg_advisory_lock(hashtext(\'nx.schema\'))');
    expect(pgMock.end).toHaveBeenCalledWith(pgMock.clients[0]);
    await driver.close();
  });

  it('maps lock timeout and detects connection loss during a schema change, cleaning up both clients', async () => {
    const driver = await open();
    const timedOut = Object.assign(new Error('lock timeout'), { code: '55P03' });
    pgMock.query.mockImplementationOnce(async () => ({ rows: [] }));
    pgMock.query.mockRejectedValueOnce(timedOut);
    await expect(driver.withSchemaLock(async () => 'unreachable')).rejects.toThrow(/Another schema change is in progress/);
    expect(pgMock.end).toHaveBeenCalledWith(pgMock.clients[0]);

    pgMock.query.mockResolvedValue({ rows: [] });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const locking = driver.withSchemaLock(async () => {
      pgMock.clients[1]!.emit('error', new Error('lock connection lost'));
      await blocked;
      return 'done';
    });
    await Promise.resolve();
    await Promise.resolve();
    release();
    await expect(locking).rejects.toThrow(/Lost the schema lock connection/);
    expect(pgMock.end).toHaveBeenCalledWith(pgMock.clients[1]);
    await driver.close();
  });
});
