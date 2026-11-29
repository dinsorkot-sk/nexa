import { createError, getRouterParam, proxyRequest } from 'h3'

// A dotted engine name such as `res.partner` or `x_invoice`: segments of lowercase letters, digits and `_`, each starting
// with a letter; never an empty segment, so `..`, `.` and `a..b` cannot match.
const MODEL = String.raw`[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*`
// An xml id such as `pack_th_accounting.action_payments`, written the same way with upper case allowed.
const XML_ID = String.raw`[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*`

const UI_ACTION = new RegExp(`^ui/action/${XML_ID}$`)
const UI_BUTTONS = new RegExp(`^ui/buttons/${MODEL}$`)
const UI_VIEW = new RegExp(`^ui/view/${MODEL}/(?:list|form|search|kanban)$`)
// Only the model methods the employee app needs to read, pick, edit and press buttons (`button`: the engine checks the
// button, its guard and the caller's rights). `call/<method>`, `onchange`, `copy`, `read_group`, `default_get`,
// `search_count` and the rest stay closed until a screen needs them.
const MODEL_METHOD = new RegExp(`^model/(${MODEL})/(search_read|read|fields_get|name_search|create|write|unlink|button)$`)
// Engine and security models the employee app never reaches from a browser, whatever a user's rights are: metadata and
// rules (`ir.*`, `base.*`, `nx.*`), the message bus, users and groups (users: see USER_LOOKUP_METHODS), system settings
// and precision. Models of the pack and of users (`x_*`), partners, companies and the business modules stay open; the
// engine still decides every right.
const BLOCKED_MODEL = /^(?:(?:ir|base|nx|bus)(?:\.|$)|res\.users(?:\.|$)|res\.groups(?:\.|$)|res\.config(?:\.|$)|decimal\.precision$|mail\.(?:followers|tracking\.value|message\.subtype)$)/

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

// Users stay readable by name only: the pack's screens pick and label a salesperson (a many2one to `res.users`), but nothing
// in a browser may list their details or create, change or delete a user.
const USER_LOOKUP_METHODS = new Set(['fields_get', 'name_search', 'read'])

function modelMethodAllowed(path: string): boolean {
  const match = MODEL_METHOD.exec(path)
  if (!match) return false
  const [, model, method] = match
  if (model === 'res.users') return USER_LOOKUP_METHODS.has(method!)
  return !BLOCKED_MODEL.test(model!)
}

function isAllowedApiPath(path: string): boolean {
  // the engine decides every right; this list only keeps the browser's reach small
  return EXACT.has(path) || UI_ACTION.test(path) || UI_BUTTONS.test(path) || UI_VIEW.test(path) || modelMethodAllowed(path)
}

export default defineEventHandler((event) => {
  const path = getRouterParam(event, 'path')
  if (!path || !isAllowedApiPath(path)) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }

  const apiBase = useRuntimeConfig(event).apiBase.replace(/\/+$/, '')
  return proxyRequest(event, `${apiBase}/${path}`)
})
