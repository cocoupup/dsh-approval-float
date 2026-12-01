/* Windows approval popup / task-finished cards — host half.
 *
 * All of the behaviour lives in the browser bundle (`./client`). It selects native approval or the
 * single Windows Toast surface through `window.dshDesktop.cards`. This half exists so the profile
 * bundle has a loadable host entry.
 */

export const name = 'dsh-approval-float'
export const inject = []

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context the loader hands us.
 */
export function apply(ctx) {
  ctx.logger?.info?.('Approval Float 0.4.0 ready (single Windows popup)')
}
