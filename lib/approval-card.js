/* Card description validation for the browser -> host toast boundary.
 * The browser owns all user-facing wording; the host validates shapes and lengths
 * before anything reaches the Windows toast engine. */

const APPROVAL_CARD_KEYS = new Set([
  'key', 'kind', 'app', 'title', 'question', 'detail',
  'detailShowLabel', 'detailHideLabel', 'inputPlaceholder', 'timeoutMs',
  'actions', 'cancelAction', 'showMark', 'showMore', 'closable', 'focus',
])
const APPROVAL_CARD_KINDS = new Set(['approval', 'notice', 'question'])
const APPROVAL_CARD_TONES = new Set(['primary', 'danger', 'plain'])
const APPROVAL_CARD_ACTION_KEYS = new Set(['id', 'label', 'tone'])

/** @param {unknown} value @param {boolean} asking */
export function readApprovalCard(value, asking) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('approval card must be an object')
  }
  const card = value
  for (const key of Object.keys(card)) {
    if (!APPROVAL_CARD_KEYS.has(key)) throw new Error(`unknown approval card field ${key}`)
  }
  const text = (field, limit, required) => {
    const raw = card[field]
    if (raw === undefined || raw === null) {
      if (required) throw new Error(`approval card needs ${field}`)
      return undefined
    }
    if (typeof raw !== 'string') throw new Error(`approval card ${field} must be text`)
    const trimmed = raw.trim()
    if (trimmed.length === 0) {
      if (required) throw new Error(`approval card needs ${field}`)
      return undefined
    }
    if (trimmed.length > limit) throw new Error(`approval card ${field} is too long`)
    return trimmed
  }
  const flag = (field, fallback) => {
    const raw = card[field]
    if (raw === undefined) return fallback
    if (typeof raw !== 'boolean') throw new Error(`approval card ${field} must be a boolean`)
    return raw
  }
  const key = text('key', 200, true)
  const kind = card.kind ?? 'notice'
  if (typeof kind !== 'string' || !APPROVAL_CARD_KINDS.has(kind)) {
    throw new Error('approval card kind is invalid')
  }
  if (asking !== (kind === 'approval')) {
    throw new Error('approval card kind does not match its channel')
  }
  const timeout = card.timeoutMs
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 1000 || timeout > 600000)) {
    throw new Error('approval card timeout is invalid')
  }
  const rawActions = card.actions
  if (!Array.isArray(rawActions) || rawActions.length < 1 || rawActions.length > 4) {
    throw new Error('approval card needs one to four actions')
  }
  const actions = rawActions.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`approval card action ${index} must be an object`)
    }
    for (const field of Object.keys(entry)) {
      if (!APPROVAL_CARD_ACTION_KEYS.has(field)) throw new Error(`unknown approval card action field ${field}`)
    }
    const id = entry.id
    const label = entry.label
    if (typeof id !== 'string' || id.length === 0 || id.length > 60) {
      throw new Error(`approval card action ${index} needs a short id`)
    }
    if (typeof label !== 'string' || label.trim().length === 0 || label.length > 40) {
      throw new Error(`approval card action ${index} needs a short label`)
    }
    const tone = entry.tone ?? 'plain'
    if (typeof tone !== 'string' || !APPROVAL_CARD_TONES.has(tone)) {
      throw new Error(`approval card action ${index} has an invalid tone`)
    }
    return { id, label: label.trim(), tone }
  })
  if (new Set(actions.map((action) => action.id)).size !== actions.length) {
    throw new Error('approval card action ids must be unique')
  }
  const cancelAction = text('cancelAction', 60, false)
  if (cancelAction !== undefined && !actions.some((action) => action.id === cancelAction)) {
    throw new Error('approval card cancel action is not one of its actions')
  }
  return {
    key,
    kind,
    app: text('app', 60, false) ?? 'DeepSeek Harness',
    title: text('title', 160, true),
    question: text('question', 600, false),
    detail: text('detail', 1200, false),
    detailShowLabel: text('detailShowLabel', 40, false),
    detailHideLabel: text('detailHideLabel', 40, false),
    inputPlaceholder: text('inputPlaceholder', 100, false),
    ...(timeout === undefined ? {} : { timeoutMs: Math.round(timeout) }),
    actions,
    ...(cancelAction === undefined ? {} : { cancelAction }),
    showMark: flag('showMark', true),
    showMore: flag('showMore', true),
    closable: flag('closable', true),
    focus: flag('focus', false),
  }
}
