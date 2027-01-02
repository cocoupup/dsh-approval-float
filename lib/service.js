/* Host-side job manager for approval and task-finished Windows toasts. */
import { readApprovalCard } from './approval-card.js'

const DONE_TTL_MS = 5 * 60 * 1000
const MAX_JOBS = 128
const CLIENT_ID = /^[A-Za-z0-9_-]{8,80}$/

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

function assertClientId(value) {
  if (typeof value !== 'string' || !CLIENT_ID.test(value)) {
    throw new HttpError(400, 'invalid client id')
  }
  return value
}

export class ApprovalService {
  constructor(toast, options = {}) {
    this.toast = toast
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.warn = typeof options.warn === 'function' ? options.warn : (line) => console.warn(line)
    this.focus = typeof options.focus === 'function' ? options.focus : () => {}
    this.jobs = new Map()
    this.disposed = false
  }

  available() {
    if (this.disposed) return false
    try { return this.toast.available() === true } catch { return false }
  }

  async context() {
    if (!this.available()) throw new HttpError(503, 'toast-unavailable')
    let idleSeconds
    try { idleSeconds = await this.toast.systemIdleSeconds() } catch { idleSeconds = null }
    if (typeof idleSeconds !== 'number' || !Number.isFinite(idleSeconds)) {
      throw new HttpError(503, 'idle-unavailable')
    }
    return { available: true, idleSeconds: Math.max(0, Math.floor(idleSeconds)) }
  }

  start(clientId, card) {
    assertClientId(clientId)
    if (!this.available()) throw new HttpError(503, 'toast-unavailable')
    if (this.jobs.size >= MAX_JOBS) throw new HttpError(429, 'too-many-toasts')
    let normalized
    try {
      normalized = readApprovalCard(card, card?.kind === 'approval')
    } catch (error) {
      throw new HttpError(400, error?.message || 'invalid card')
    }
    if (this.jobs.has(normalized.key)) throw new HttpError(409, 'duplicate-toast-key')
    const job = {
      key: normalized.key,
      clientId,
      kind: normalized.kind,
      state: 'pending',
      result: undefined,
      error: undefined,
      timer: undefined,
      createdAt: this.now(),
    }
    this.jobs.set(job.key, job)
    job.promise = Promise.resolve()
      .then(() => {
        if (normalized.kind === 'approval') return this.toast.ask(normalized)
        if (normalized.kind === 'question') return this.toast.question(normalized)
        return this.toast.notice(normalized)
      })
      .then((result) => {
        if (job.state !== 'pending') return
        if ((normalized.kind === 'notice' || normalized.kind === 'question') && result?.action === 'open') {
          try { this.focus() } catch { /* foreground restore is best-effort */ }
        }
        job.state = 'done'
        job.result = result ?? null
        this.scheduleCleanup(job)
      }, (error) => {
        if (job.state !== 'pending') return
        job.state = 'error'
        job.error = error instanceof Error ? error.message : String(error)
        this.warn('[approval-float] toast job failed: ' + job.error)
        this.scheduleCleanup(job)
      })
    return { key: job.key }
  }

  scheduleCleanup(job) {
    if (job.timer !== undefined) clearTimeout(job.timer)
    job.timer = setTimeout(() => {
      if (job.state !== 'pending') this.jobs.delete(job.key)
    }, DONE_TTL_MS)
    job.timer.unref?.()
  }

  result(clientId, key) {
    assertClientId(clientId)
    if (typeof key !== 'string' || key.length === 0 || key.length > 200) {
      throw new HttpError(400, 'invalid toast key')
    }
    const job = this.jobs.get(key)
    if (job === undefined || job.clientId !== clientId) return { state: 'missing' }
    if (job.state === 'pending') return { state: 'pending' }
    this.jobs.delete(key)
    if (job.timer !== undefined) clearTimeout(job.timer)
    if (job.state === 'error') return { state: 'error', message: job.error || 'toast-failed' }
    return { state: 'done', result: job.result ?? null }
  }

  async cancel(clientId, key) {
    assertClientId(clientId)
    if (typeof key !== 'string' || key.length === 0 || key.length > 200) {
      throw new HttpError(400, 'invalid toast key')
    }
    const job = this.jobs.get(key)
    if (job === undefined || job.clientId !== clientId) return { removed: false }
    const wasPending = job.state === 'pending'
    if (job.timer !== undefined) clearTimeout(job.timer)
    job.state = 'cancelled'
    this.jobs.delete(key)
    if (wasPending) {
      try { await this.toast.cancel(key) } catch { /* the engine may already be gone */ }
    }
    return { removed: wasPending }
  }

  async cancelClient(clientId) {
    assertClientId(clientId)
    let removed = 0
    for (const job of [...this.jobs.values()]) {
      if (job.clientId !== clientId) continue
      const outcome = await this.cancel(clientId, job.key)
      if (outcome.removed) removed += 1
    }
    return { removed }
  }

  diagnostic(stage, detail) {
    try { this.toast.diagnostic(stage, detail) } catch { /* diagnostics are best-effort */ }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const job of [...this.jobs.values()]) {
      if (job.timer !== undefined) clearTimeout(job.timer)
      const wasPending = job.state === 'pending'
      job.state = 'cancelled'
      this.jobs.delete(job.key)
      if (wasPending) {
        try { void Promise.resolve(this.toast.cancel(job.key)).catch(() => {}) } catch { /* best-effort */ }
      }
    }
    try { this.toast.dispose() } catch { /* best-effort */ }
  }
}

export const APPROVAL_SERVICE_TESTING = Object.freeze({ DONE_TTL_MS, MAX_JOBS })
