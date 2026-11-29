/**
 * Dates from the engine arrive as ISO datetimes at UTC midnight ("2026-03-10T00:00:00.000Z") and are written back as
 * "YYYY-MM-DD" (S4-c, G8). A date is a calendar day, never a moment: cut the text, do not convert time zones.
 *
 *   dateOnly('2026-03-10T00:00:00.000Z') -> '2026-03-10'
 *   dateOnly('2026-03-10')               -> '2026-03-10'
 *   dateOnly(null)                       -> ''
 *   dateOnly('10/03/2026')               -> ''           (not an ISO date: nothing is guessed)
 *   formatThaiDate('2026-03-10T00:00:00.000Z') -> '10 มี.ค. 2569'
 */
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/

export function dateOnly(value: unknown): string {
  if (typeof value === 'string') {
    const match = ISO_DAY.exec(value)
    if (!match) return ''
    const [, y, m, d] = match
    return isRealDay(Number(y), Number(m), Number(d)) ? `${y}-${m}-${d}` : ''
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString().slice(0, 10)
  }
  return ''
}

/** The value to send for a date field: 'YYYY-MM-DD', or null for an empty input (clears the field). */
export function toApiDate(value: unknown): string | null {
  const day = dateOnly(value)
  return day || null
}

function isRealDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** Thai display of a calendar day (Buddhist year), or '' when there is none. */
export function formatThaiDate(value: unknown): string {
  const day = dateOnly(value)
  if (!day) return ''
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  return new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)))
}
