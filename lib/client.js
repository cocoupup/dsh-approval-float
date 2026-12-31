/* Windows approval and task-finished popups - browser half.
 *
 * The browser half owns approval routing, window-state decisions, session grants
 * and task-finished quick replies. Native Windows toasts are posted by this
 * bundle's own host half over authenticated loopback routes; the DSH desktop
 * shell does not need a preload bridge, main-process IPC or an app.asar patch.
 */
window.__ModuleLoader__.load({
  id: 'dsh-approval-float',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const EVENT = 'approval/request'
    const BASE = '/dsh-approval-float'

    const TITLE = '命令审批'
    const NOTICE_TITLE = '任务完成'
    const ACTION_ALLOW = 'allow'
    const ACTION_ALLOW_SESSION = 'allow-session'
    const ACTION_REJECT = 'reject'
    const ACTION_OPEN = 'open'
    const ACTION_SEND = 'send'
    // The routing threshold is a client behaviour constant, not a synced Host config.
    const IDLE_SECONDS = 180
    const zh = {
      title: TITLE,
      allow: '允许',
      allowSession: '本会话允许',
      reject: '拒绝',
      detailShow: '查看详情',
      detailHide: '收起详情',
      done: NOTICE_TITLE,
      doneBody: '本轮任务已结束。',
      ok: '知道了',
      send: '发送',
      replyPlaceholder: '回复 DeepSeek Harness…',
      allowBody: '是否允许执行该操作？',
      demoDetail: 'workspace_write · 示例调用',
    }

    function clientId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return crypto.randomUUID().replace(/-/g, '').slice(0, 16)
        }
      } catch { /* fall through */ }
      return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
    }
    const CLIENT_ID = clientId()

    function timeoutSignal(ms) {
      try { return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined }
      catch { return undefined }
    }

    /** One sentence a human can read, preferring the host-localised display text. */
    function sentence(ctx, request) {
      if (request.displayReason !== undefined && typeof ctx.locale?.resolveText === 'function') {
        try {
          const text = ctx.locale.resolveText(request.displayReason)
          if (typeof text === 'string' && text.length > 0) return text
        } catch {
          // A locale without the requested key must not swallow the request.
        }
      }
      if (typeof request.reason === 'string' && request.reason.length > 0) return request.reason
      return `工具 ${String(request.toolName)} 请求执行`
    }

    /**
     * Session-scoped allowlist identity.
     *
     * The key is the stable clause before the first colon of the reason, so a
     * grant covers a class of requests (e.g. one sandbox escalation target)
     * without widening beyond that privilege target.
     */
    function fingerprint(request) {
      const reason = typeof request.reason === 'string' ? request.reason.replace(/\s+/g, ' ').trim() : ''
      if (reason === '') return String(request.toolName)
      const cut = reason.indexOf(':')
      if (cut <= 0) return reason
      return reason.slice(0, cut).trim()
    }

    function detailOf(request) {
      const parts = []
      if (typeof request.toolName === 'string') parts.push(request.toolName)
      if (typeof request.callId === 'string') parts.push(request.callId)
      return parts.join(' · ')
    }

    exports.name = 'dsh-approval-float-client'
    exports.inject = ['sessions', 'remote', 'uiSession', 'uiSession:sessionStatus', 'uiWorkspace', 'locale']

    exports.apply = function apply(ctx) {
      let stopped = false
      const activeRuns = new Set()

      async function request(route, options = {}) {
        const { method = 'GET', body, signal, keepalive = false } = options
        const init = {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
          ...(signal === undefined ? {} : { signal }),
          ...(keepalive ? { keepalive: true } : {}),
        }
        const response = await fetch(BASE + route, init)
        let data
        try { data = await response.json() } catch { data = null }
        if (!response.ok) {
          const error = new Error(data?.error || ('HTTP ' + response.status))
          error.status = response.status
          throw error
        }
        return data
      }

      function diagnostic(stage, detail) {
        void request('/diagnostic', { method: 'POST', body: { stage, detail }, signal: timeoutSignal(2000) }).catch(() => {})
      }

      const grants = new Map()
      let counter = 0
      const stats = {
        asks: 0, grantHits: 0, cards: 0, delegated: 0, native: 0,
        toastUnavailable: 0, taskToasts: 0, taskReplies: 0, taskOpens: 0,
      }

      const grantOf = (sessionId) => {
        const id = sessionId === undefined ? '*' : String(sessionId)
        let set = grants.get(id)
        if (set === undefined) { set = new Set(); grants.set(id, set) }
        return set
      }

      function identityOf(ctxOfAgent, request) {
        const sessionId = typeof ctx.sessions?.scopeOf === 'function' ? ctx.sessions.scopeOf(ctxOfAgent) : undefined
        return { sessionId, grant: fingerprint(request) }
      }

      /** Start one host-side toast job and poll for its settlement. */
      function runToast(card, signal) {
        return new Promise((resolve) => {
          let settled = false
          let startDone = false
          let cancelledOnHost = false
          let timer

          const cancelHost = (keepalive = false) => {
            if (cancelledOnHost) return
            cancelledOnHost = true
            try {
              void request('/cancel', {
                method: 'POST',
                body: { clientId: CLIENT_ID, key: card.key },
                signal: timeoutSignal(5000),
                keepalive,
              }).catch(() => {})
            } catch { /* best-effort cancellation */ }
          }

          const finish = (kind, value) => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            try { signal?.removeEventListener?.('abort', onAbort) } catch { /* ignore */ }
            activeRuns.delete(stop)
            resolve({ kind, value })
          }

          const onAbort = () => {
            if (settled) return
            if (startDone) cancelHost()
            finish('aborted')
          }

          const stop = () => {
            if (settled) return
            if (startDone) cancelHost(true)
            finish('aborted')
          }
          activeRuns.add(stop)

          if (signal !== undefined && typeof signal.addEventListener === 'function') {
            if (signal.aborted) { finish('aborted'); return }
            signal.addEventListener('abort', onAbort, { once: true })
          }

          function poll() {
            if (settled) return
            request(`/result?clientId=${encodeURIComponent(CLIENT_ID)}&key=${encodeURIComponent(card.key)}`, {
              signal: timeoutSignal(5000),
            }).then((state) => {
              if (settled) return
              if (state?.state === 'pending') {
                timer = setTimeout(poll, 250)
                return
              }
              if (state?.state === 'done') { finish('toast', state.result ?? null); return }
              finish('unavailable')
            }).catch((error) => {
              console.warn('[approval-float] toast poll failed:', error)
              cancelHost()
              finish('unavailable')
            })
          }

          void (async () => {
            try {
              const started = await request('/start', {
                method: 'POST',
                body: { clientId: CLIENT_ID, card },
                signal: timeoutSignal(15000),
              })
              startDone = true
              if (!started?.ok) { finish('unavailable'); return }
              if (settled) { cancelHost(true); return }
              poll()
            } catch (error) {
              console.warn('[approval-float] toast start failed:', error)
              startDone = true
              finish('unavailable')
            }
          })()
        })
      }

      /** Page-visible focus state plus the host's system-wide idle time. */
      async function contextView() {
        const page = typeof document !== 'undefined' ? document : undefined
        const visible = page === undefined ? true : page.visibilityState !== 'hidden'
        const focused = typeof page?.hasFocus === 'function' ? page.hasFocus() === true : true
        const minimized = !visible
        // Idle time only matters for a foreground, visible window: it decides whether
        // DSH keeps the approval in-window. A background/hidden window shows the toast
        // regardless, so skip the host's PowerShell idle query and pop sooner.
        if (!focused || !visible) return { focused, minimized, visible, idleSeconds: null }
        const host = await request('/context', { method: 'POST', body: {}, signal: timeoutSignal(6000) })
        const idleSeconds = host?.idleSeconds
        if (typeof idleSeconds !== 'number' || !Number.isFinite(idleSeconds)) throw new Error('host returned no idle time')
        return { focused, minimized, visible, idleSeconds }
      }

      /** Ask through the one Windows popup, or leave the request to DSH. */
      async function askFor(request, identity) {
        const { sessionId, grant } = identity
        const signal = request.signal
        counter += 1
        stats.cards += 1
        const key = `${CLIENT_ID}-approval-${counter}`
        const payload = {
          key,
          kind: 'approval',
          app: 'DeepSeek Harness',
          title: t('title'),
          question: sentence(ctx, request),
          detail: detailOf(request),
          detailShowLabel: t('detailShow'),
          detailHideLabel: t('detailHide'),
          actions: [
            { id: ACTION_ALLOW, label: t('allow'), tone: 'primary' },
            { id: ACTION_ALLOW_SESSION, label: t('allowSession') },
            { id: ACTION_REJECT, label: t('reject'), tone: 'danger' },
          ],
          cancelAction: ACTION_REJECT,
          showMark: true, showMore: true, closable: true,
        }
        const toast = await runToast(payload, signal)
        if (toast.kind === 'aborted') return 'cancel'
        if (toast.kind !== 'toast') { stats.toastUnavailable += 1; return null }
        const chosen = toast.value
        if (chosen === null || chosen === undefined || chosen === 'open') return null
        if (chosen === ACTION_ALLOW_SESSION) {
          grantOf(sessionId).add(grant)
          return ACTION_ALLOW
        }
        return chosen
      }

      const t = (key) => zh[key]

      /** The waterfall answer: decide here, or hand the request to the next answerer. */
      async function answer(ctxOfAgent, request, next) {
        stats.asks += 1
        const identity = identityOf(ctxOfAgent, request)
        if (grantOf(identity.sessionId).has(identity.grant)) {
          stats.grantHits += 1
          return 'allowed-once'
        }
        let view
        try {
          view = await contextView()
        } catch (error) {
          console.warn('[approval-float] desktop context failed:', error)
          stats.delegated += 1
          return next()
        }
        if (view?.focused === true
          && view.minimized !== true
          && view.visible !== false
          && (view.idleSeconds === null || view.idleSeconds < IDLE_SECONDS)) {
          stats.native += 1
          return next()
        }
        let chosen
        try {
          chosen = await askFor(request, identity)
        } catch (error) {
          console.warn('[approval-float] approval popup failed:', error)
          return next()
        }
        if (request.signal?.aborted === true) return 'cancelled'
        if (chosen === null || chosen === undefined || chosen === 'cancel') {
          stats.delegated += 1
          return next()
        }
        if (chosen === ACTION_REJECT) return 'rejected'
        if (chosen === ACTION_ALLOW) return 'allowed-once'
        return next()
      }

      /* ------------------------------------------------------------ listener wiring */

      const prepended = new Set()
      let prependFailed = false

      /** Absolute event key the API gateway dispatches forwarded events under. */
      function eventKey() {
        const events = ctx.remote?.events
        const prefix = events?.eventPrefix
        return typeof prefix === 'string' ? `${prefix}${EVENT}` : undefined
      }

      /** Register ahead of the built-in answerer on the gateway's randomised key. */
      function prepend() {
        if (prepended.size > 0 || prependFailed) return
        const key = eventKey()
        if (key === undefined) { prependFailed = true; return }
        try {
          ctx.events.on(key, function (request, next) {
            return answer(this, request, next)
          }, { prepend: true })
          prepended.add(key)
        } catch (error) {
          prependFailed = true
          console.warn('[approval-float] could not prepend the approval listener:', error)
        }
      }

      const disposeAppended = ctx.remote.$on(EVENT, function (request, next) {
        if (prepended.size > 0) return next()
        return answer(this, request, next)
      })

      prepend()
      const timer = setInterval(() => {
        if (prepended.size > 0 || prependFailed) clearInterval(timer)
        else prepend()
      }, 500)
      const stopRetry = setTimeout(() => clearInterval(timer), 30_000)
      if (prepended.size > 0) clearInterval(timer)

      /* ------------------------------------------------------------ task finished */

      async function sendToastReply(sessionId, value) {
        const text = typeof value?.text === 'string' ? value.text.trim() : ''
        if (text.length === 0) return
        diagnostic('reply-start', { sessionId, textLength: text.length })
        let sent = false
        if (typeof ctx.sessions?.using === 'function') {
          diagnostic('reply-retain', { sessionId, source: 'approvalFloatReply' })
          await ctx.sessions.using(sessionId, { source: 'approvalFloatReply' }, async (reference) => {
            const session = reference?.binding?.session
            if (typeof session?.prompt !== 'function') {
              throw new Error(`completed session ${String(sessionId)} has no prompt face`)
            }
            diagnostic('reply-submit', { sessionId })
            const result = await session.prompt([{ type: 'text', text }], 'queue')
            if (result?.ok !== true) {
              const code = result?.error?.code ?? 'unknown'
              const message = result?.error?.message ?? 'session.prompt was not accepted'
              throw new Error(`session.prompt failed: ${String(code)}: ${String(message)}`)
            }
            sent = true
          })
        } else {
          const scoped = typeof ctx.sessions?.scope === 'function' ? ctx.sessions.scope(sessionId) : undefined
          const conversation = typeof scoped?.get === 'function' ? scoped.get('conversation') : undefined
          if (typeof conversation?.send !== 'function') {
            throw new Error(`completed session ${String(sessionId)} has no conversation service`)
          }
          await conversation.send(text)
          sent = true
        }
        if (!sent) throw new Error(`completed session ${String(sessionId)} reply was not sent`)
        stats.taskReplies += 1
        diagnostic('reply-sent', { sessionId, textLength: text.length })
      }

      function openToastSession(sessionId) {
        const openSession = ctx.uiWorkspace?.openSession
        if (typeof openSession !== 'function') throw new Error('uiWorkspace.openSession is unavailable')
        openSession.call(ctx.uiWorkspace, sessionId)
        stats.taskOpens += 1
      }

      const running = new Map()
      try {
        for (const [sessionId, status] of ctx.uiSession.sessionStatus.getSnapshot()) {
          running.set(sessionId, status.running === true)
        }
      } catch { /* snapshot not ready */ }
      const unsubscribe = ctx.uiSession.sessionStatus.subscribe(() => {
        const snapshot = ctx.uiSession.sessionStatus.getSnapshot()
        for (const [sessionId, status] of snapshot) {
          const was = running.get(sessionId)
          const now = status.running === true
          running.set(sessionId, now)
          if (was !== true || now) continue
          const summary = ctx.sessions.list.getSnapshot().byId[sessionId]
          if (summary === undefined) continue
          if (summary.origin === 'subagent' || summary.parentId !== undefined) continue
          counter += 1
          stats.taskToasts += 1
          const notice = {
            key: `${CLIENT_ID}-notice-${counter}`,
            kind: 'notice',
            app: 'DeepSeek Harness',
            title: t('done'),
            question: summary.cwd === undefined ? t('doneBody') : `${t('doneBody')}\n${summary.cwd}`,
            inputPlaceholder: t('replyPlaceholder'),
            actions: [{ id: ACTION_SEND, label: t('send'), tone: 'primary' }],
            cancelAction: ACTION_SEND,
            showMore: false,
            closable: true,
          }
          Promise.resolve(runToast(notice)).then((toast) => {
            if (toast.kind !== 'toast') return
            const value = toast.value
            if (value?.action === ACTION_OPEN) { openToastSession(sessionId); return }
            if (value?.action !== ACTION_SEND) return
            return sendToastReply(sessionId, value)
          }).catch((error) => {
            diagnostic('reply-failed', {
              sessionId,
              name: typeof error?.name === 'string' ? error.name : 'Error',
              message: typeof error?.message === 'string' ? error.message.slice(0, 500) : String(error).slice(0, 500),
            })
            console.warn('[approval-float] task-finished reply failed:', error)
          })
        }
      })

      ctx.effect(() => () => {
        stopped = true
        clearInterval(timer)
        clearTimeout(stopRetry)
        for (const stop of [...activeRuns]) { try { stop() } catch { /* ignore */ } }
        activeRuns.clear()
        try { unsubscribe() } catch { /* observable already torn down */ }
        try { disposeAppended?.() } catch { /* idempotent teardown */ }
        try {
          void request('/cancel-client', { method: 'POST', body: { clientId: CLIENT_ID }, keepalive: true }).catch(() => {})
        } catch { /* ignore */ }
      })

      // Manual probe for verification: `__dshApprovalFloat.demo()` shows one Windows Toast.
      let demoCount = 0
      window.__dshApprovalFloat = {
        demo: () => {
          demoCount += 1
          return runToast({
            key: `${CLIENT_ID}-demo-${demoCount}`,
            kind: 'approval',
            app: 'DeepSeek Harness',
            title: TITLE,
            question: zh.allowBody ?? '是否允许执行该操作？',
            detail: zh.demoDetail ?? '',
            detailShowLabel: zh.detailShow,
            detailHideLabel: zh.detailHide,
            actions: [
              { id: ACTION_ALLOW, label: zh.allow, tone: 'primary' },
              { id: ACTION_ALLOW_SESSION, label: zh.allowSession },
              { id: ACTION_REJECT, label: zh.reject, tone: 'danger' },
            ],
            cancelAction: ACTION_REJECT,
          })
        },
        notice: () => {
          demoCount += 1
          return runToast({
            key: `${CLIENT_ID}-notice-demo-${demoCount}`,
            kind: 'notice',
            app: 'DeepSeek Harness',
            title: NOTICE_TITLE,
            question: zh.doneBody,
            inputPlaceholder: zh.replyPlaceholder,
            actions: [{ id: ACTION_SEND, label: zh.send, tone: 'primary' }],
            cancelAction: ACTION_SEND,
            showMore: false,
            closable: true,
          })
        },
        state: () => ({
          base: BASE,
          clientId: CLIENT_ID,
          prepended: [...prepended],
          grants: [...grants].map(([id, set]) => [id, [...set]]),
          idleSeconds: IDLE_SECONDS,
          stats: { ...stats },
        }),
      }

      void request('/health', { signal: timeoutSignal(3000) }).then((health) => {
        console.info('[approval-float] Windows approval popup ready', {
          hostAvailable: health?.available === true,
          prepended: prepended.size > 0,
        })
      }).catch((error) => {
        console.warn('[approval-float] plugin host unavailable; approvals stay in-window:', error?.message || error)
      })
    }

    return module.exports
  },
})
