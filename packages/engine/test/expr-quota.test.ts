import { describe, expect, it, vi } from 'vitest';
import { evaluateExpression, evaluateExpressionAsync } from '../src/expr/index.js';

describe('NX-Expr runtime quotas', () => {
  it('allows a brief scheduler pause with the default safety net, including on async replay', async () => {
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time += 30);
    try {
      expect(evaluateExpression('1 + 2')).toBe(3);
      await expect(evaluateExpressionAsync('find_value() + 2', {}, {
        asyncHelpers: { find_value: { resolve: () => 1 } },
      })).resolves.toBe(3);
    } finally { clock.mockRestore(); }
  });

  it('charges steps for collection work even when the clock is frozen', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      expect(() => evaluateExpression('items.sum()', { items: [1, 2, 3, 4, 5] }, { maxSteps: 5 }))
        .toThrow('Expression step quota exceeded');
    } finally { clock.mockRestore(); }
  });

  it.each([{ elapsed: 250, options: {} }, { elapsed: 15, options: { timeoutMs: 15 } }])(
    'rejects a final helper that exceeds the $elapsed ms wall-clock limit',
    ({ elapsed, options }) => {
      let now = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      try {
        expect(() => evaluateExpression('last_value()', {
          last_value: () => { now = elapsed; return 1; },
        }, { ...options, helpers: ['last_value'] })).toThrow('Expression time quota exceeded');
      } finally { clock.mockRestore(); }
    },
  );
});
