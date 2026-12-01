/* Windows approval and task-finished popups - browser half.
 *
 * Approvals and task-finished notices use the Windows Toast surface exposed by the desktop shell.
 * The bundle maps approval answers back onto the approval waterfall and sends task-finished quick
 * replies through the completed session's conversation service.
 *
 * `@deepseek-ai/dsh-client-ui-approval` answers `approval/request` from an appended listener on a
 * per-connection randomised event key, so a plain `ctx.remote.$on` registers behind it and never
 * runs. This bundle therefore installs a prepended listener on that same key first, which makes the
 * Windows popup authoritative, and keeps the appended registration as the fallback for every
 * environment without the shell bridge (web build, tests).
 */
window.__ModuleLoader__.load({
  id: 'dsh-approval-float',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const EVENT = 'approval/request'

    const TITLE = '命令审批'
    const NOTICE_TITLE = '任务完成'
    const ACTION_ALLOW = 'allow'
    const ACTION_ALLOW_SESSION = 'allow-session'
    const ACTION_REJECT = 'reject'
    const ACTION_OPEN = 'open'
    const ACTION_SEND = 'send'
    // Static profile client entries cannot receive the host-half patch config. Keep the routing
    // threshold explicit here so the effective behaviour matches the documented contract.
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

    /** The shell bridge, or undefined outside the desktop app. */
    function bridge() {
      const desktop = window.dshDesktop
      if (desktop === undefined || desktop === null) return undefined
      const cards = desktop.cards
      if (cards === undefined || cards === null) return undefined
      return typeof cards.context === 'function' ? cards : undefined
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
     * "Allow for this session" must cover a *class* of request, not one exact sentence: a
     * sandbox escalation carries the model's own justification
     * (`escalate sandbox to danger-full-access: <justification>`), and a fresh justification is
     * written for every attempt. Keying on the whole sentence would therefore never match twice,
     * which makes the button a no-op.
     *
     * The key is the stable clause before the first colon — `escalate sandbox to
     * danger-full-access` — so the grant is bounded to that privilege target and never widens.
     * A reason with no colon keeps its full text.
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
    exports.inject = ['sessions', 'remote', 'uiSession', 'uiWorkspace', 'locale']

    exports.apply = function apply(ctx) {
      const cards = bridge()
      // Outside the desktop shell there is no Windows popup; the in-window card stays authoritative.
      if (cards === undefined) {
        console.info('[approval-float] no desktop card bridge; keeping the in-window approval card')
        return
      }

      const t = (key) => zh[key]
      function diagnostic(stage, detail) {
        try {
          Promise.resolve(cards.diagnostic?.(stage, detail)).catch(() => {})
        } catch {
          // Diagnostics are best-effort and must not affect delivery.
        }
      }
      const grants = new Map()
      let counter = 0
      /* Probe counters: `asks` counts every request that reached this bundle, `grantHits` the ones
         answered from the session allowlist without opening a popup. */
      const stats = {
        asks: 0,
        grantHits: 0,
        cards: 0,
        delegated: 0,
        native: 0,
        toastUnavailable: 0,
        taskToasts: 0,
        taskReplies: 0,
        taskOpens: 0,
      }

      const grantOf = (sessionId) => {
        const id = sessionId === undefined ? '*' : String(sessionId)
        let set = grants.get(id)
        if (set === undefined) {
          set = new Set()
          grants.set(id, set)
        }
        return set
      }

      function identityOf(ctxOfAgent, request) {
        const sessionId = typeof ctx.sessions?.scopeOf === 'function' ? ctx.sessions.scopeOf(ctxOfAgent) : undefined
        return { sessionId, grant: fingerprint(request) }
      }

      function askToast(payload, signal) {
        if (typeof cards.toast !== 'function') {
          stats.toastUnavailable += 1
          return Promise.resolve({ kind: 'unavailable' })
        }
        return new Promise((resolve) => {
          let settled = false
          const finish = (kind, value) => {
            if (settled) return
            settled = true
            signal?.removeEventListener?.('abort', onAbort)
            resolve({ kind, value })
          }
          const unavailable = () => {
            stats.toastUnavailable += 1
            finish('unavailable')
          }
          const onAbort = () => {
            Promise.resolve(cards.cancelToast?.(payload.key)).catch(() => {})
            finish('aborted')
          }
          if (signal !== undefined && typeof signal.addEventListener === 'function') {
            if (signal.aborted) {
              onAbort()
              return
            }
            signal.addEventListener('abort', onAbort, { once: true })
          }
          Promise.resolve(cards.toast(payload)).then((value) => {
            if (value === null || value === undefined || value === 'open') unavailable()
            else finish('toast', value)
          }, (error) => {
            console.warn('[approval-float] native toast failed:', error)
            unavailable()
          })
        })
      }

      /** Ask through the one Windows popup, or leave the request to DSH. */
      async function askFor(request, identity) {
        const { sessionId, grant } = identity
        const signal = request.signal
        counter += 1
        stats.cards += 1
        const key = `approval-${counter}`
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
          showMark: true,
          showMore: true,
          closable: true,
        }

        const toast = await askToast(payload, signal)
        if (toast.kind === 'aborted') return 'cancel'
        const chosen = toast.kind === 'toast' ? toast.value : null
        if (chosen === null) return null
        if (chosen === ACTION_ALLOW_SESSION) {
          grantOf(sessionId).add(grant)
          return ACTION_ALLOW
        }
        return chosen
      }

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
          view = await cards.context()
        } catch (error) {
          console.warn('[approval-float] desktop context failed:', error)
          stats.delegated += 1
          return next()
        }
        if (view?.focused === true
          && view.minimized !== true
          && view.visible !== false
          && view.idleSeconds < IDLE_SECONDS) {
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
        if (request.signal?.aborted === true) {
          // The tool call died while the popup was open. Answering here keeps the in-window card
          // from parking on a request nobody can still use.
          return 'cancelled'
        }
        if (chosen === null || chosen === undefined || chosen === 'cancel') {
          // No surface (popup unavailable or closed): let the in-window card
          // decide, so the request stays answerable instead of silently failing.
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
        if (key === undefined) {
          prependFailed = true
          return
        }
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
      // A connection generation can hand out a fresh prefix; retry briefly.
      const timer = setInterval(() => {
        if (prepended.size > 0 || prependFailed) clearInterval(timer)
        else prepend()
      }, 500)
      setTimeout(() => clearInterval(timer), 30_000)
      if (prepended.size > 0) clearInterval(timer)

      /* ------------------------------------------------------------ task finished */

      async function sendToastReply(sessionId, value) {
        const text = typeof value?.text === 'string' ? value.text.trim() : ''
        if (text.length === 0) return
        diagnostic('reply-start', { sessionId, textLength: text.length })
        let sent = false
        if (typeof ctx.sessions?.using === 'function') {
          diagnostic('reply-retain', { sessionId, source: 'approvalFloatReply' })
          await ctx.sessions.using(
            sessionId,
            { source: 'approvalFloatReply' },
            async (reference) => {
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
            },
          )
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
        if (typeof openSession !== 'function') {
          throw new Error('uiWorkspace.openSession is unavailable')
        }
        openSession.call(ctx.uiWorkspace, sessionId)
        stats.taskOpens += 1
      }

      const running = new Map()
      // Seed the baseline: a session that is already running when this bundle loads must still
      // produce a "finished" notice on its first true -> false transition.
      try {
        for (const [sessionId, status] of ctx.uiSession.sessionStatus.getSnapshot()) {
          running.set(sessionId, status.running === true)
        }
      } catch {
        // A snapshot that is not ready yet simply leaves the baseline empty.
      }
      const unsubscribe = ctx.uiSession.sessionStatus.subscribe(() => {
        const snapshot = ctx.uiSession.sessionStatus.getSnapshot()
        for (const [sessionId, status] of snapshot) {
          const was = running.get(sessionId)
          const now = status.running === true
          running.set(sessionId, now)
          if (was !== true || now) continue
          const summary = ctx.sessions.list.getSnapshot().byId[sessionId]
          if (summary === undefined) continue
          if (summary.origin === 'subagent' || summary.parentSessionId !== undefined) continue
          counter += 1
          stats.taskToasts += 1
          Promise.resolve(cards.toastNotice?.({
            key: `notice-${counter}`,
            kind: 'notice',
            app: 'DeepSeek Harness',
            title: t('done'),
            question: summary.cwd === undefined ? t('doneBody') : `${t('doneBody')}\n${summary.cwd}`,
            inputPlaceholder: t('replyPlaceholder'),
            actions: [{ id: ACTION_SEND, label: t('send'), tone: 'primary' }],
            cancelAction: ACTION_SEND,
            showMore: false,
            closable: true,
          })).then((value) => {
            if (value?.action === ACTION_OPEN) {
              openToastSession(sessionId)
              return
            }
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
        clearInterval(timer)
        try {
          unsubscribe()
        } catch {
          // The observable may already be torn down with the session service.
        }
        try {
          disposeAppended?.()
        } catch {
          // Idempotent teardown.
        }
      })

      // Manual probe for verification: `__dshApprovalFloat.demo()` shows one Windows Toast.
      let demoCount = 0
      window.__dshApprovalFloat = {
        demo: () =>
          cards.toast({
            key: `demo-${++demoCount}`,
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
          }),
        notice: () =>
          cards.toastNotice?.({
            key: `notice-demo-${++demoCount}`,
            kind: 'notice',
            app: 'DeepSeek Harness',
            title: NOTICE_TITLE,
            question: zh.doneBody,
            inputPlaceholder: zh.replyPlaceholder,
            actions: [{ id: ACTION_SEND, label: zh.send, tone: 'primary' }],
            cancelAction: ACTION_SEND,
          }),
        state: () => ({
          prepended: [...prepended],
          grants: [...grants].map(([id, set]) => [id, [...set]]),
          idleSeconds: IDLE_SECONDS,
          stats: { ...stats },
        }),
      }

      console.info('[approval-float] Windows approval popup ready', {
        prepended: prepended.size > 0,
      })
    }

    return module.exports
  },
})
