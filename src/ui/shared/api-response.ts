export interface UnwrappedApiResponse<T = any> {
  ok: boolean
  data: T | null
  error?: string
  raw: any
}

/**
 * Centralize host response envelope unwrapping.
 *
 * Historically some routes were read as `res.ok` and others as
 * `res.data.ok`. Both shapes are accepted as long as an explicit failure in
 * either envelope is respected.
 */
export function unwrapApiResponse<T = any>(res: any): UnwrappedApiResponse<T> {
  if (!res || typeof res !== 'object') {
    return { ok: false, data: null, error: undefined, raw: res }
  }
  const outerOk = typeof res.ok === 'boolean' ? res.ok : undefined
  const inner = res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : null
  const innerOk = inner && typeof inner.ok === 'boolean' ? inner.ok : undefined
  const ok = outerOk === false || innerOk === false ? false : outerOk === true || innerOk === true
  const data = inner ?? (res.data !== undefined ? res.data : res)
  const error =
    (inner && typeof inner.error === 'string' && inner.error) ||
    (typeof res.error === 'string' && res.error) ||
    undefined
  return { ok, data: data as T, error, raw: res }
}

export function apiErrorMessage(res: { error?: string } | null | undefined, fallback: string): string {
  return (res && res.error) || fallback
}
