import { createError, getRouterParam, proxyRequest } from 'h3'

// A dotted engine name such as `res.partner` or `x_invoice`: segments of lowercase letters, digits and `_`, each starting
// with a letter; never an empty segment, so `..`, `.` and `a..b` cannot match.
const MODEL = String.raw`[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*`
// An xml id such as `pack_th_accounting.action_payments`, written the same way with upper case allowed.
const XML_ID = String.raw`[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*`

const UI_ACTION = new RegExp(`^ui/action/${XML_ID}$`)
const UI_BUTTONS = new RegExp(`^ui/buttons/${MODEL}$`)
const UI_VIEW = new RegExp(`^ui/view/${MODEL}/(?:list|form|search|kanban)$`)
// Only the model methods the employee app needs to read, pick and edit records. `call/<method>`, `button`, `onchange`,
// `copy`, `read_group` and the rest stay closed until a screen needs them.
const MODEL_METHOD = new RegExp(`^model/${MODEL}/(?:search_read|read|fields_get|name_search|create|write|unlink)$`)

const EXACT = new Set([
  // sign-in and the current user
  'auth/login',
  'auth/logout',
  'auth/me',
  // Studio
  'studio/models',
  'studio/model',
  'studio/field',
  'studio/view',
  'studio/mixins',
  'studio/mixin/attach',
  // employee app menus
  'ui/menus',
])

function isAllowedApiPath(path: string): boolean {
  // the engine decides every right; this list only keeps the browser's reach small
  return EXACT.has(path) || UI_ACTION.test(path) || UI_BUTTONS.test(path) || UI_VIEW.test(path) || MODEL_METHOD.test(path)
}

export default defineEventHandler((event) => {
  const path = getRouterParam(event, 'path')
  if (!path || !isAllowedApiPath(path)) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }

  const apiBase = useRuntimeConfig(event).apiBase.replace(/\/+$/, '')
  return proxyRequest(event, `${apiBase}/${path}`)
})
