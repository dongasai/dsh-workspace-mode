/**
 * Host half of the workspace-mode plugin.
 *
 * The plugin owns no Host state: the inheritance is computed and applied in the
 * browser from the Client session list and the public session-create call, so
 * the Host side exists only to give the bundle a mountable entry.
 */

/** Cordis plugin name (Loader diagnostics). */
export const name = 'workspace-mode'

/** Nothing to install on the Host. */
export function apply() {}
