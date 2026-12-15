export interface ParsedCsvLine {
  date: string;
  name: string;
  ref: string;
  amount: number;
}

export interface SkippedCsvRow {
  rowNumber: number;
  raw: string;
  reason: string;
}

export interface BankCsvParseResult {
  lines: ParsedCsvLine[];
  skipped: SkippedCsvRow[];
}

export interface SuggestableMoveLine {
  id: number;
  x_residual?: number;
  x_residual_currency?: number;
}

export interface SuggestableStatementLine {
  id: number;
  x_amount: number;
}

export function splitCsvRow(row: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '"') {
      if (quoted && row[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (ch === ',' && !quoted) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Parses a bank CSV amount string, supporting commas, currency symbols (e.g. ฿, $, THB),
 * and accounting parenthesized negatives like "(1,070.00)".
 */
export function parseCsvAmount(raw: string | undefined): number | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;

  let negative = false;
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    negative = true;
    cleaned = cleaned.slice(1, -1).trim();
  }

  cleaned = cleaned.replace(/[฿$€£¥,\s]/g, '').replace(/^(THB|USD|EUR|GBP|JPY)/i, '');
  if (!cleaned) return null;

  if (cleaned.startsWith('-')) {
    negative = !negative;
    cleaned = cleaned.slice(1);
  } else if (cleaned.startsWith('+')) {
    cleaned = cleaned.slice(1);
  }

  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  const signed = negative ? -num : num;
  return Number(signed.toFixed(2));
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year
    && dt.getUTCMonth() === month - 1
    && dt.getUTCDate() === day
  );
}

/**
 * Normalizes YYYY-MM-DD, YYYY/MM/DD, DD/MM/YYYY, or DD-MM-YYYY into ISO YYYY-MM-DD.
 * Returns null if the date string is malformed or represents an invalid calendar date.
 */
export function normalizeCsvDate(raw: string | undefined, fallbackIsoDate: string): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return /^\d{4}-\d{2}-\d{2}$/.test(fallbackIsoDate) ? fallbackIsoDate : null;
  }

  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(trimmed);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  const dmyMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(trimmed);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    let year = Number(dmyMatch[3]);
    if (year >= 2400) year -= 543;
    if (!isValidCalendarDate(year, month, day)) return null;
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  return null;
}

/**
 * Parses bank statement CSV text into valid lines and explicit skipped-row diagnostics.
 */
export function parseBankCsv(rawCsv: string, fallbackDate: string): BankCsvParseResult {
  const raw = rawCsv.trim();
  if (!raw) return { lines: [], skipped: [] };

  const rawLines = raw.split(/\r?\n/);
  const rows = rawLines
    .map((line, index) => ({ rowNumber: index + 1, raw: line, cols: splitCsvRow(line) }))
    .filter((entry) => entry.cols.some(Boolean));

  if (rows.length < 2) {
    return {
      lines: [],
      skipped: rows.length === 1
        ? [{ rowNumber: rows[0]!.rowNumber, raw: rows[0]!.raw, reason: 'Missing data rows after header' }]
        : [],
    };
  }

  const header = rows[0]!.cols.map((h) => h.toLowerCase());
  const dateIdx = header.findIndex((h) => h.includes('date'));
  const descIdx = header.findIndex((h) => h.includes('desc') || h.includes('label') || h.includes('name') || h.includes('detail'));
  const refIdx = header.findIndex((h) => h.includes('ref'));
  const amtIdx = header.findIndex((h) => h === 'amount' || h.includes('amount'));
  const debitIdx = header.findIndex((h) => h.includes('debit') || h.includes('withdraw'));
  const creditIdx = header.findIndex((h) => h.includes('credit') || h.includes('deposit'));

  const lines: ParsedCsvLine[] = [];
  const skipped: SkippedCsvRow[] = [];

  for (const entry of rows.slice(1)) {
    const r = entry.cols;
    const rawDate = dateIdx >= 0 ? r[dateIdx] : r[0];
    const date = normalizeCsvDate(rawDate, fallbackDate);
    if (!date) {
      skipped.push({
        rowNumber: entry.rowNumber,
        raw: entry.raw,
        reason: `Invalid date "${rawDate ?? ''}"`,
      });
      continue;
    }

    const name = (descIdx >= 0 ? r[descIdx] : r[1]) || 'Bank transaction';
    const ref = refIdx >= 0 ? (r[refIdx] || '') : '';

    let amount: number | null = null;
    if (amtIdx >= 0) {
      amount = parseCsvAmount(r[amtIdx]);
      if (amount === null) {
        skipped.push({
          rowNumber: entry.rowNumber,
          raw: entry.raw,
          reason: `Invalid amount "${r[amtIdx] ?? ''}"`,
        });
        continue;
      }
    } else if (debitIdx >= 0 || creditIdx >= 0) {
      const rawDebit = debitIdx >= 0 ? (r[debitIdx] ?? '').trim() : '';
      const rawCredit = creditIdx >= 0 ? (r[creditIdx] ?? '').trim() : '';
      const debit = rawDebit ? parseCsvAmount(rawDebit) : 0;
      const credit = rawCredit ? parseCsvAmount(rawCredit) : 0;
      if (debit === null || credit === null) {
        skipped.push({
          rowNumber: entry.rowNumber,
          raw: entry.raw,
          reason: `Invalid debit/credit "${rawDebit || rawCredit}"`,
        });
        continue;
      }
      amount = Number((credit - debit).toFixed(2));
    } else {
      skipped.push({
        rowNumber: entry.rowNumber,
        raw: entry.raw,
        reason: 'Missing Amount or Debit/Credit column',
      });
      continue;
    }

    if (amount === 0) {
      skipped.push({
        rowNumber: entry.rowNumber,
        raw: entry.raw,
        reason: 'Zero amount',
      });
      continue;
    }

    lines.push({ date, name, ref, amount });
  }

  return { lines, skipped };
}

/**
 * Matches unreconciled bank statement lines to open move lines by exact signed amount,
 * excluding move lines already linked to another statement line or already assigned in this pass.
 */
export function matchSuggestedMoveLines<
  TStmt extends SuggestableStatementLine,
  TMove extends SuggestableMoveLine,
>(
  stmtLines: TStmt[],
  openMoveLines: TMove[],
  alreadyLinkedMoveLineIds: Iterable<number> = [],
): Record<number, TMove | undefined> {
  const used = new Set<number>(alreadyLinkedMoveLineIds);
  const matches: Record<number, TMove | undefined> = {};

  for (const stmt of stmtLines) {
    if (!Number.isFinite(stmt.x_amount) || Math.abs(stmt.x_amount) < 0.01) continue;
    const match = openMoveLines.find((m) => {
      if (used.has(m.id)) return false;
      const raw = m.x_residual_currency ?? m.x_residual ?? 0;
      const residual = Number.isFinite(Number(raw)) ? Number(raw) : 0;
      return Math.abs(residual - stmt.x_amount) < 0.01;
    });
    if (match) {
      used.add(match.id);
      matches[stmt.id] = match;
    }
  }

  return matches;
}
