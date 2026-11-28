import { defineConfig } from 'vitest/config';

// Default `vitest run` config, only limiting parallelism: every test file boots Nest + PGlite
// (hundreds of MB each), so unbounded workers (plus turbo running other packages) hit OOM and timeouts.
export default defineConfig({
  test: {
    pool: 'forks',
    maxWorkers: 2,
    minWorkers: 1,
  },
});
