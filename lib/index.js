/* dsh-approval-float host half.
 *
 * Runs inside the DSH host process: owns the Windows toast engine and exposes it to
 * the browser half through authenticated loopback routes. No Electron main/preload
 * patch or app.asar modification is required. */
import { DesktopApprovalToast } from '../files/lib/win-approval-toast.js'
import { ApprovalService } from './service.js'
import { BASE, createHandler } from './routes.js'
import { focusDshWindow } from './focus-window.js'

export const name = 'dsh-approval-float'
export const inject = []

const VERSION = '0.6.0'

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  const warn = (line) => {
    try { ctx.logger?.warn?.(line) } catch { console.warn(line) }
  }
  const toast = new DesktopApprovalToast({ warn })
  const service = new ApprovalService(toast, { warn, focus: () => { focusDshWindow() } })
  service.diagnostic('host-started', { version: VERSION, osBuild: toast.osBuild })
  ctx.effect(() => () => service.dispose())

  ctx.inject(['webServer', 'connection'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: BASE,
      handler: createHandler(
        service,
        () => scope.get('connection'),
        () => {
          let authentication
          try { authentication = scope.get('connection:authentication') } catch { /* older key form */ }
          if (authentication !== undefined) return authentication
          return scope.get('connection.authentication')
        },
      ),
    }))
  })

  ctx.logger?.info?.(`Approval Float ${VERSION} ready (single Windows popup, plugin host)`)
}
