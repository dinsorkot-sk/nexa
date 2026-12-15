import { describe, expect, it } from 'vitest';
import {
  matchSuggestedMoveLines,
  normalizeCsvDate,
  parseBankCsv,
  parseCsvAmount,
} from '../app/utils/bankCsv';

describe('bankCsv helpers', () => {
  it('parses currency symbols, commas, and parenthesized negatives', () => {
    expect(parseCsvAmount('฿1,070.00')).toBe(1070);
    expect(parseCsvAmount('(฿400.50)')).toBe(-400.5);
    expect(parseCsvAmount('THB -250')).toBe(-250);
    expect(parseCsvAmount('invalid')).toBeNull();
    expect(parseCsvAmount('')).toBeNull();
  });

  it('normalizes ISO and DD/MM/YYYY dates and rejects invalid calendar dates', () => {
    expect(normalizeCsvDate('2026-07-10', '2026-07-01')).toBe('2026-07-10');
    expect(normalizeCsvDate('10/07/2026', '2026-07-01')).toBe('2026-07-10');
    expect(normalizeCsvDate('10/07/2569', '2026-07-01')).toBe('2026-07-10');
    expect(normalizeCsvDate('', '2026-07-01')).toBe('2026-07-01');
    expect(normalizeCsvDate('31/02/2026', '2026-07-01')).toBeNull();
    expect(normalizeCsvDate('not-a-date', '2026-07-01')).toBeNull();
  });

  it('parses valid CSV rows and surfaces invalid/zero rows in skipped', () => {
    const csv = [
      'Date,Description,Reference,Amount',
      '10/07/2026,Customer deposit,INV/2026/0001,"฿1,070.00"',
      '11/07/2026,Vendor fee,BILL/1,(400.00)',
      '31/02/2026,Bad date row,BAD/1,100.00',
      '12/07/2026,Zero row,ZERO/1,0.00',
      '13/07/2026,Bad amount,BAD/2,abc',
    ].join('\n');

    const res = parseBankCsv(csv, '2026-07-01');
    expect(res.lines).toEqual([
      { date: '2026-07-10', name: 'Customer deposit', ref: 'INV/2026/0001', amount: 1070 },
      { date: '2026-07-11', name: 'Vendor fee', ref: 'BILL/1', amount: -400 },
    ]);
    expect(res.skipped).toHaveLength(3);
    expect(res.skipped.map((s) => s.rowNumber)).toEqual([4, 5, 6]);
  });

  it('matches suggested move lines by sign and excludes already-matched or duplicate lines', () => {
    const stmtLines = [
      { id: 1, x_amount: 1070 },
      { id: 2, x_amount: 1070 },
      { id: 3, x_amount: -400 },
      { id: 4, x_amount: 500 },
    ];
    const openMoveLines = [
      { id: 10, x_residual_currency: -1070 }, // opposite sign for stmt #1/#2
      { id: 11, x_residual_currency: 1070 }, // already linked in DB
      { id: 12, x_residual_currency: 1070 }, // matches stmt #1 only
      { id: 13, x_residual_currency: 400 }, // opposite sign for stmt #3
      { id: 14, x_residual_currency: -400 }, // matches stmt #3
    ];

    const matches = matchSuggestedMoveLines(stmtLines, openMoveLines, [11]);
    expect(matches[1]?.id).toBe(12);
    expect(matches[2]).toBeUndefined(); // not suggested twice
    expect(matches[3]?.id).toBe(14);
    expect(matches[4]).toBeUndefined();
  });
});
