/**
 * Engine and API errors reach the screen as `{ error: { type, message } }` with an HTTP status. The message is often
 * English (engine) or fixed text of a starter pack (already Thai, or English for older checks). This turns any of them
 * into Thai text for people, by status and type first, then by known message, and never shows raw English.
 *
 *   describeError({ status: 403, data: { error: { type: 'access', message: "You are not allowed to read 'x' records (user 3)" } } })
 *     -> { kind: 'permission', title: 'ไม่มีสิทธิ์', message: 'คุณไม่มีสิทธิ์ทำรายการนี้', status: 403, detail: "You are not ..." }
 *   describeError({ status: 422, data: { error: { type: 'validation', message: 'ยอดลดหนี้เกิน ...' } } })
 *     -> { kind: 'validation', ..., message: 'ยอดลดหนี้เกิน ...' }                       (already Thai: kept as written)
 *   describeError({ status: 422, data: { error: { type: 'validation', message: 'Nothing to post' } } })
 *     -> message: 'ไม่มีรายการให้ลงบัญชี'
 *   describeError({ status: 401 }) -> { kind: 'session', message: 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง' }
 *   describeError(new Error('boom')) -> { kind: 'unknown', message: 'ดำเนินการไม่สำเร็จ กรุณาลองใหม่ หรือติดต่อผู้ดูแลระบบ' }
 */
export type ErrorKind = 'session' | 'permission' | 'missing' | 'conflict' | 'validation' | 'busy' | 'unknown'

export interface ThaiError {
  kind: ErrorKind
  title: string
  message: string
  status?: number
  /** the text the server sent when it was not Thai, for a details line (never shown as the message itself) */
  detail?: string
}

const THAI = /[฀-๿]/

/** Known English messages (engine, and checks of the starter pack written before it was Thai): [pattern, Thai text]. */
const KNOWN: [RegExp, string][] = [
  [/^Nothing to post/i, 'ไม่มีรายการให้ลงบัญชี'],
  [/Seller tax ID \(13 digits\) and branch are required/i, 'ต้องกรอกเลขประจำตัวผู้เสียภาษี 13 หลักและสาขาของบริษัทผู้ขาย'],
  [/Buyer tax ID \(13 digits\) and branch are required/i, 'ต้องกรอกเลขประจำตัวผู้เสียภาษี 13 หลักและสาขาของลูกค้า'],
  [/Credit and debit notes need the original invoice and a reason/i, 'ใบลดหนี้และใบเพิ่มหนี้ต้องอ้างอิงใบกำกับภาษีเดิมและระบุเหตุผล'],
  [/Unbalanced entry/i, 'รายการบัญชีไม่สมดุล (เดบิตไม่เท่าเครดิต)'],
  [/Invalid account or missing partner/i, 'บัญชีไม่ถูกต้อง หรือขาดข้อมูลลูกค้า'],
  [/Company currency mismatch|Company mismatch/i, 'บริษัทหรือสกุลเงินของรายการไม่ตรงกัน'],
  [/Currency mismatch/i, 'สกุลเงินของรายการไม่ตรงกัน'],
  [/can only increase/i, 'วันล็อกบัญชีเพิ่มได้อย่างเดียว ลดหรือล้างไม่ได้'],
  [/on or before the (hard|soft) lock date/i, 'วันที่นี้อยู่ในช่วงที่ล็อกบัญชีแล้ว'],
  [/This operation is not allowed for record \d+ in its current state/i, 'ทำรายการนี้ไม่ได้ในสถานะปัจจุบันของรายการ'],
  [/Transition .* is not allowed for your groups/i, 'คุณไม่มีสิทธิ์ทำรายการนี้ ติดต่อผู้จัดการบัญชี'],
  [/Transition .* is not allowed for record/i, 'ทำรายการนี้ไม่ได้ในสถานะปัจจุบันของรายการ'],
  [/Cannot .* it is '.*', expected/i, 'ทำรายการนี้ไม่ได้ในสถานะปัจจุบันของรายการ'],
  [/can only be (set|changed) by a transition/i, 'สถานะเปลี่ยนได้เฉพาะผ่านปุ่มดำเนินการ แก้ตรงไม่ได้'],
  [/is locked|locked in state|cannot be (modified|changed|deleted) in state/i, 'รายการนี้ถูกล็อกแล้ว แก้ไขหรือลบไม่ได้'],
  [/was modified by another user/i, 'เอกสารนี้ถูกแก้ไขโดยผู้อื่นแล้ว กรุณาโหลดใหม่'],
  [/ are frozen in state|is frozen in state/i, 'เอกสารอยู่ในสถานะที่แก้ไขไม่ได้แล้ว (รายการย่อยถูกล็อก)'],
  [/Record is unavailable|Record rules forbid read/i, 'ไม่มีสิทธิ์เข้าถึงรายการนี้'],
  [/Record rules forbid/i, 'คุณไม่มีสิทธิ์ทำรายการนี้กับรายการนี้'],
  [/not allowed to (read|write|create|delete|unlink)/i, 'คุณไม่มีสิทธิ์ทำรายการนี้'],
  [/is restricted/i, 'ข้อมูลบางส่วนถูกจำกัดสิทธิ์'],
  [/is read-only for you/i, 'ฟิลด์นี้แก้ไขได้เฉพาะบางบทบาท'],
  [/Field '.*' is required/i, 'ยังกรอกข้อมูลที่จำเป็นไม่ครบ'],
  [/already exist|duplicate|unique/i, 'ข้อมูลซ้ำกับที่มีอยู่แล้ว'],
  [/Invalid login or password|invalid credentials/i, 'เข้าสู่ระบบไม่สำเร็จ ตรวจสอบรหัสบริษัท ผู้ใช้ และรหัสผ่านอีกครั้ง'],
  [/Too many (sign-in|login) attempts|rate limit/i, 'ลองเข้าสู่ระบบบ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่'],
  [/exceeds the limit of \d+ per request/i, 'เลือกรายการมากเกินไปสำหรับการตรวจปุ่มครั้งเดียว กรุณาเลือกให้น้อยลง'],
]

const TITLES: Record<ErrorKind, string> = {
  session: 'เซสชันหมดอายุ',
  permission: 'ไม่มีสิทธิ์',
  missing: 'ไม่พบรายการ',
  conflict: 'รายการถูกแก้ไปแล้ว',
  validation: 'ทำรายการไม่ได้',
  busy: 'ระบบใช้เวลานานเกินไป',
  unknown: 'ดำเนินการไม่สำเร็จ',
}

const DEFAULTS: Record<ErrorKind, string> = {
  session: 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง',
  permission: 'คุณไม่มีสิทธิ์ทำรายการนี้ ติดต่อผู้จัดการบัญชี',
  missing: 'ไม่มีสิทธิ์เข้าถึงรายการนี้',
  conflict: 'รายการนี้ถูกแก้ไขโดยผู้อื่น กรุณาโหลดใหม่แล้วลองอีกครั้ง',
  validation: 'ข้อมูลไม่ถูกต้องหรือทำรายการนี้ไม่ได้ในตอนนี้',
  busy: 'ใช้เวลานานเกินไป กรุณาลองใหม่ หรือเลือกรายการให้น้อยลง',
  unknown: 'ดำเนินการไม่สำเร็จ กรุณาลองใหม่ หรือติดต่อผู้ดูแลระบบ',
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const e = error as { statusCode?: unknown; status?: unknown; response?: { status?: unknown } }
  for (const v of [e.statusCode, e.status, e.response?.status]) if (typeof v === 'number') return v
  return undefined
}

function bodyOf(error: unknown): { type?: string; message?: string } {
  if (typeof error !== 'object' || error === null) return {}
  const data = (error as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return {}
  const nested = (data as { error?: unknown }).error
  const source = typeof nested === 'object' && nested !== null ? nested as Record<string, unknown> : data as Record<string, unknown>
  const message = typeof source.message === 'string' ? source.message : Array.isArray(source.message) ? source.message.join(', ') : undefined
  return { ...(typeof source.type === 'string' ? { type: source.type } : {}), ...(message ? { message } : {}) }
}

function kindOf(status: number | undefined, type: string | undefined): ErrorKind {
  if (status === 401 || type === 'unauthorized') return 'session'
  if (status === 403 || type === 'access') return 'permission'
  if (status === 404 || type === 'missing') return 'missing'
  if (status === 409 || type === 'conflict') return 'conflict'
  if (status === 408 || status === 504) return 'busy'
  if (status === 400 || status === 422 || type === 'validation' || type === 'user' || type === 'bad_request') return 'validation'
  return 'unknown'
}

export function describeError(error: unknown): ThaiError {
  const status = statusOf(error)
  const { type, message } = bodyOf(error)
  const kind = kindOf(status, type)
  let text = DEFAULTS[kind]
  if (message) {
    if (THAI.test(message)) text = message
    else {
      const hit = KNOWN.find(([pattern]) => pattern.test(message))
      if (hit) text = hit[1]
    }
  }
  return { kind, title: TITLES[kind], message: text, ...(status !== undefined ? { status } : {}), ...(message && !THAI.test(message) ? { detail: message } : {}) }
}

/** Shorthand for places that only need the sentence. */
export function thaiErrorMessage(error: unknown): string {
  return describeError(error).message
}
