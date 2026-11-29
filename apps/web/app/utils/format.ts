/**
 * Number and money display with Intl (Thai locale), kept in one place.
 *
 *   formatNumber(1234.5)            -> '1,234.5'
 *   formatNumber(1234.5, 2)         -> '1,234.50'
 *   formatNumber(null)              -> ''
 *   formatMoney(1070)               -> '฿1,070.00'
 *   formatMoney(-963, 'THB')        -> '-฿963.00'
 *   formatMoney(10, 'XX')           -> '10.00 XX'    (unknown currency code: shown as plain text)
 */
export function formatNumber(value: unknown, fractionDigits?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  const options = fractionDigits === undefined
    ? { maximumFractionDigits: 6 }
    : { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }
  return new Intl.NumberFormat('th-TH', options).format(value)
}

export function formatMoney(value: unknown, currency = 'THB'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  try {
    return new Intl.NumberFormat('th-TH', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).format(value)
  } catch {
    return `${formatNumber(value, 2)} ${currency}`
  }
}
