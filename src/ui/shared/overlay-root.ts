/**
 * Resolve the host overlay root once for every modal/portal layer.
 *
 * The host contract requires overlays to render inside `sdk.ui.overlayRoot()`
 * when available, falling back to `document.body` otherwise.
 */
export function resolveOverlayRoot(sdkClient?: any, doc?: Document): HTMLElement {
  const targetDocument = doc || (typeof document !== 'undefined' ? document : undefined)
  if (sdkClient && typeof sdkClient === 'object') {
    try {
      const root = sdkClient.ui?.overlayRoot?.()
      if (root && typeof root === 'object' && (root as HTMLElement).nodeType === 1) {
        return root as HTMLElement
      }
    } catch {
      // Fall back to document.body below.
    }
  }
  return (targetDocument?.body || targetDocument?.documentElement) as HTMLElement
}
