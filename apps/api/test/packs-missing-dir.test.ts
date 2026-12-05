import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const readdir = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async (orig) => ({ ...(await orig<typeof import('node:fs/promises')>()), readdir }));

import { PacksService } from '../src/engine/packs.service';

const failWith = (code: string) => readdir.mockImplementation(async () => { throw Object.assign(new Error(code), { code }); });

describe('PacksService with a missing packs directory', () => {
  beforeEach(() => { readdir.mockReset(); });

  it('lists no packs when the directory is absent', async () => {
    failWith('ENOENT');
    await expect(new PacksService().list()).resolves.toEqual([]);
  });

  it('reports an unknown pack on load when the directory is absent', async () => {
    failWith('ENOENT');
    await expect(new PacksService().load('anything')).rejects.toThrow("Unknown starter pack 'anything'");
  });

  it('still propagates other filesystem errors', async () => {
    failWith('EACCES');
    await expect(new PacksService().list()).rejects.toThrow('EACCES');
  });
});
