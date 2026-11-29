import type { FieldInfo } from '../composables/useEngineApi'
import { dateOnly, formatDateTime } from './dates'
import { formatMoney, formatNumber } from './format'

/**
 * How one value of a list is shown, from the field's type and the `widget` the view names. A widget the screen does not
 * know is ignored (the type decides). No model or field names here: widgets are a vocabulary of the views, not of a model.
 */
export type BadgeColor = 'neutral' | 'success' | 'warning' | 'error' | 'info' | 'primary'
export interface Badge { label: string; color: BadgeColor }
export interface Cell { text: string; badge?: Badge; align: 'left' | 'right' | 'center' }

/** `nx_payment_state`: the payment state of an invoice written by the Thai accounting pack. */
const PAYMENT_STATES: Record<string, Badge> = {
  not_paid: { label: 'ยังไม่ชำระ', color: 'warning' },
  partial: { label: 'ชำระบางส่วน', color: 'info' },
  paid: { label: 'ชำระแล้ว', color: 'success' },
  cancelled: { label: 'ยกเลิกแล้ว', color: 'error' },
}

const WIDGETS: Record<string, (value: unknown) => Badge | null> = {
  nx_payment_state: (value) => (typeof value === 'string' ? PAYMENT_STATES[value] ?? { label: value, color: 'neutral' } : null),
}

export function knownWidget(name: unknown): boolean {
  return typeof name === 'string' && name in WIDGETS
}

export interface CellContext {
  /** the shown name of a many2one value (from the name lookup), when there is one */
  label?: string
  /** decimals of a float, from `fields_get` `digits` ([precision, scale]) */
  scale?: number
  currency?: string
}

/** Scale (decimals) out of the `digits` of `fields_get`, which may be [precision, scale], a number or absent. */
export function scaleOf(digits: unknown): number | undefined {
  if (Array.isArray(digits) && typeof digits[1] === 'number') return digits[1]
  return undefined
}

/**
 *   cell('2026-03-10T00:00:00.000Z', { type: 'date' }) -> { text: '2026-03-10', align: 'left' }
 *   cell(1070, { type: 'float' }, { scale: 2 })         -> { text: '1,070.00', align: 'right' }
 *   cell(1070, { type: 'monetary' })                     -> { text: '฿1,070.00', align: 'right' }
 *   cell('draft', { type: 'selection', selection: [['draft', 'ร่าง']] }) -> { text: 'ร่าง', align: 'left' }
 *   cell(true, { type: 'boolean' })                      -> { text: 'ใช่', align: 'center' }
 *   cell([1, 2], { type: 'one2many' })                   -> { text: '2 รายการ', align: 'right' }
 *   cell('paid', { type: 'char' }, {}, 'nx_payment_state') -> badge 'ชำระแล้ว'
 */
export function cell(value: unknown, info: Pick<FieldInfo, 'type' | 'selection'>, ctx: CellContext = {}, widget?: unknown): Cell {
  const widgetBadge = typeof widget === 'string' ? WIDGETS[widget]?.(value) : null
  if (widgetBadge) {
    // a selection field carries its own texts (fields_get): they win over the built-in ones, which only colour the badge
    const own = info.selection?.find(([key]) => key === value)?.[1]
    const badge = own ? { ...widgetBadge, label: own } : widgetBadge
    return { text: badge.label, badge, align: 'left' }
  }
  if (value === null || value === undefined || value === false && info.type !== 'boolean') return { text: '', align: info.type === 'integer' || info.type === 'float' || info.type === 'monetary' ? 'right' : 'left' }
  switch (info.type) {
    case 'date': return { text: dateOnly(value), align: 'left' }
    case 'datetime': return { text: formatDateTime(value), align: 'left' }
    case 'integer': return { text: formatNumber(value, 0), align: 'right' }
    case 'float': return { text: formatNumber(value, ctx.scale), align: 'right' }
    case 'monetary': return { text: formatMoney(value, ctx.currency), align: 'right' }
    case 'boolean': return { text: value ? 'ใช่' : 'ไม่', align: 'center' }
    case 'selection': {
      const found = info.selection?.find(([key]) => key === value)
      return { text: found ? found[1] : String(value), align: 'left' }
    }
    case 'many2one': return { text: ctx.label ?? (typeof value === 'number' ? `#${value}` : String(value)), align: 'left' }
    case 'one2many': case 'many2many':
      return { text: Array.isArray(value) ? `${value.length} รายการ` : '', align: 'right' }
    case 'json': case 'binary': case 'reference': return { text: '…', align: 'left' }
    default: return { text: String(value), align: 'left' }
  }
}
