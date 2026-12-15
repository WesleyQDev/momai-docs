import { lookup as dnsLookup } from 'node:dns/promises'

export interface UrlPolicyOptions {
  requireHttps?: boolean
  allowedHosts?: string[]
}

export interface LookupAddress {
  address: string
  family?: number
}

export type LookupFn = (
  hostname: string,
  opts: { all: true; verbatim: true }
) => Promise<LookupAddress[] | LookupAddress>

export type UrlPolicyErrorCode =
  | 'blocked_url'
  | 'dns_failed'
  | 'dns_private'
  | 'too_many_redirects'
  | 'redirect_missing_location'
  | 'response_too_large'

export class UrlPolicyError extends Error {
  readonly code: UrlPolicyErrorCode

  constructor(code: UrlPolicyErrorCode, message: string) {
    super(message)
    this.name = 'UrlPolicyError'
    this.code = code
  }
}

export class ResponseLimitError extends Error {
  readonly code = 'response_too_large'

  constructor(maxBytes: number) {
    super(`Response body exceeds the ${maxBytes} byte limit`)
    this.name = 'ResponseLimitError'
  }
}

export const WIKIMEDIA_IMAGE_HOSTS = ['upload.wikimedia.org', 'commons.wikimedia.org']

function normalizeHostname(rawHostname: string): string {
  let host = String(rawHostname || '').trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  while (host.endsWith('.')) host = host.slice(0, -1)
  return host
}

function parseIpv4Part(part: string): number | null {
  if (!part) return null
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const value = Number.parseInt(part.slice(2), 16)
    return Number.isSafeInteger(value) ? value : null
  }
  if (/^0[0-7]+$/.test(part)) {
    const value = Number.parseInt(part.slice(1), 8)
    return Number.isSafeInteger(value) ? value : null
  }
  if (/^\d+$/.test(part)) {
    const value = Number.parseInt(part, 10)
    return Number.isSafeInteger(value) ? value : null
  }
  return null
}

/**
 * Parses canonical dotted IPv4 as well as the legacy inet_aton forms
 * (single integer, hex, octal, and shortened dotted forms).
 */
export function parseIpv4(hostname: string): [number, number, number, number] | null {
  const host = normalizeHostname(hostname)
  if (!host || host.includes(':') || host.includes('%')) return null
  const parts = host.split('.')
  if (parts.length < 1 || parts.length > 4) return null
  const values = parts.map(parseIpv4Part)
  if (values.some((v) => v === null)) return null
  const nums = values as number[]
  if (nums.length === 1) {
    const n = nums[0]
    if (n > 0xffffffff) return null
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  }
  if (nums.length === 2) {
    if (nums[0] > 255 || nums[1] > 0xffffff) return null
    return [nums[0], (nums[1] >>> 16) & 255, (nums[1] >>> 8) & 255, nums[1] & 255]
  }
  if (nums.length === 3) {
    if (nums[0] > 255 || nums[1] > 255 || nums[2] > 0xffff) return null
    return [nums[0], nums[1], (nums[2] >>> 8) & 255, nums[2] & 255]
  }
  if (nums.some((n) => n > 255)) return null
  return [nums[0], nums[1], nums[2], nums[3]]
}

function isBlockedIpv4(bytes: [number, number, number, number]): boolean {
  const [a, b, c, d] = bytes
  const inRange = (prefix: [number, number, number, number], bits: number): boolean => {
    const ip = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
    const base = ((prefix[0] << 24) | (prefix[1] << 16) | (prefix[2] << 8) | prefix[3]) >>> 0
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (ip & mask) === (base & mask)
  }

  return (
    inRange([0, 0, 0, 0], 8) || // "this" network / unspecified
    inRange([10, 0, 0, 0], 8) || // private
    inRange([100, 64, 0, 0], 10) || // CGNAT / shared address space (includes some metadata endpoints)
    inRange([127, 0, 0, 0], 8) || // loopback
    inRange([169, 254, 0, 0], 16) || // link-local / cloud metadata
    inRange([172, 16, 0, 0], 12) || // private
    inRange([192, 0, 0, 0], 24) || // IETF protocol assignments
    inRange([192, 0, 2, 0], 24) || // TEST-NET-1
    inRange([192, 88, 99, 0], 24) || // deprecated 6to4 relay anycast
    inRange([192, 168, 0, 0], 16) || // private
    inRange([198, 18, 0, 0], 15) || // benchmarking
    inRange([198, 51, 100, 0], 24) || // TEST-NET-2
    inRange([203, 0, 113, 0], 24) || // TEST-NET-3
    inRange([224, 0, 0, 0], 4) || // multicast
    inRange([240, 0, 0, 0], 4) // reserved / broadcast
  )
}

function parseIpv6(hostname: string): number[] | null {
  let host = normalizeHostname(hostname)
  if (!host || !host.includes(':')) return null
  host = host.split('%')[0]
  if (!host) return null
  if (host.includes('.')) {
    const lastColon = host.lastIndexOf(':')
    if (lastColon < 0) return null
    const tail = host.slice(lastColon + 1)
    const v4 = parseIpv4(tail)
    if (!v4) return null
    const high = ((v4[0] << 8) | v4[1]).toString(16)
    const low = ((v4[2] << 8) | v4[3]).toString(16)
    host = `${host.slice(0, lastColon)}:${high}:${low}`
  }

  const doubleColonParts = host.split('::')
  if (doubleColonParts.length > 2) return null
  const parseGroups = (part: string): number[] | null => {
    if (!part) return []
    const groups = part.split(':')
    const out: number[] = []
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null
      out.push(Number.parseInt(group, 16))
    }
    return out
  }

  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0])
    const right = parseGroups(doubleColonParts[1])
    if (!left || !right) return null
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    return [...left, ...new Array(missing).fill(0), ...right]
  }

  const groups = parseGroups(host)
  if (!groups || groups.length !== 8) return null
  return groups
}

function isBlockedIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  const allZero = groups.every((g) => g === 0)
  if (allZero) return true // ::
  if (groups.slice(0, 7).every((g) => g === 0) && g7 === 1) return true // ::1 loopback
  if (groups.slice(0, 5).every((g) => g === 0) && g5 === 0xffff) return true // IPv4-mapped ::ffff:0:0/96
  if (groups.slice(0, 6).every((g) => g === 0)) return true // IPv4-compatible ::/96
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true // fec0::/10 site-local
  if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true // 2001:db8::/32 documentation
  if (g0 === 0x2001 && g1 === 0x0000) return true // 2001::/32 Teredo
  if (g0 === 0x2002) return true // 2002::/16 6to4
  if (g0 === 0x0064 && g1 === 0xff9b) return true // 64:ff9b::/96 NAT64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true // 100::/64 discard-only
  return false
}

/** Returns true when the supplied IP literal is in a private, loopback, link-local, metadata, or reserved range. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = normalizeHostname(rawIp)
  if (!cleaned) return true
  if (cleaned.includes(':')) {
    const groups = parseIpv6(cleaned)
    if (!groups) return true
    return isBlockedIpv6(groups)
  }
  const ipv4 = parseIpv4(cleaned)
  if (!ipv4) return true
  return isBlockedIpv4(ipv4)
}

function isIpLiteral(host: string): boolean {
  return host.includes(':') || parseIpv4(host) !== null
}

/** Hostname equals one of the allowlisted domains or is a subdomain of one. */
export function hostMatchesAllowedHosts(hostname: string, allowedHosts: string[]): boolean {
  const host = normalizeHostname(hostname)
  if (!host) return false
  return allowedHosts.some((allowed) => {
    const entry = normalizeHostname(allowed)
    if (!entry) return false
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(2)
      return host.endsWith(`.${suffix}`) && host.length > suffix.length + 1
    }
    return host === entry || host.endsWith(`.${entry}`)
  })
}

/**
 * Pure synchronous URL policy: parses with WHATWG URL semantics (which also
 * canonicalizes decimal/octal/hex IPv4 forms), rejects credentials, private or
 * reserved IP literals, and local/internal hostnames.
 */
export function parseSafePublicUrl(rawUrl: string, opts: UrlPolicyOptions = {}): URL | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (opts.requireHttps && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null

  const rawHost = parsed.hostname
  if (!rawHost) return null
  const bracketed = rawHost.startsWith('[') || rawHost.endsWith(']')
  if (bracketed && !(rawHost.startsWith('[') && rawHost.endsWith(']'))) return null
  const host = normalizeHostname(rawHost)
  if (!host || host.includes('%')) return null

  if (bracketed || host.includes(':')) {
    if (!parseIpv6(host)) return null
    if (isPrivateOrReservedIp(host)) return null
  } else {
    const ipv4 = parseIpv4(host)
    if (ipv4) {
      if (isBlockedIpv4(ipv4)) return null
    } else {
      // Numeric-looking hostnames that WHATWG did not canonicalize to IPv4 are invalid.
      if (/^(?:0x[0-9a-f]+|[0-9]+)(?:\.(?:0x[0-9a-f]+|[0-9]+))*$/i.test(host)) return null
      if (!host.includes('.')) return null
      if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain') return null
      if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.arpa')) return null
      if (!/^[a-z0-9.-]+$/.test(host)) return null
      const labels = host.split('.')
      if (labels.some((label) => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) {
        return null
      }
    }
  }

  if (opts.allowedHosts && !hostMatchesAllowedHosts(host, opts.allowedHosts)) return null
  return parsed
}

export function isSafePublicUrl(rawUrl: string, opts: UrlPolicyOptions = {}): boolean {
  return parseSafePublicUrl(rawUrl, opts) !== null
}

export interface ValidatePublicUrlOptions extends UrlPolicyOptions {
  lookup?: LookupFn
}

/**
 * Validates URL syntax and resolves DNS through node:dns/promises, rejecting
 * any hostname with a private/reserved address record.
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  opts: ValidatePublicUrlOptions = {}
): Promise<URL> {
  const parsed = parseSafePublicUrl(rawUrl, opts)
  if (!parsed) throw new UrlPolicyError('blocked_url', 'URL is not allowed by the public URL policy')

  const host = normalizeHostname(parsed.hostname)
  if (isIpLiteral(host)) return parsed

  const lookupFn: LookupFn = opts.lookup || dnsLookup
  let resolved: LookupAddress[] | LookupAddress
  try {
    resolved = await lookupFn(host, { all: true, verbatim: true })
  } catch {
    throw new UrlPolicyError('dns_failed', `Could not resolve hostname: ${host}`)
  }
  const addresses = Array.isArray(resolved) ? resolved : resolved ? [resolved] : []
  if (addresses.length === 0) {
    throw new UrlPolicyError('dns_failed', `No DNS records found for hostname: ${host}`)
  }
  for (const entry of addresses) {
    const address = typeof entry === 'string' ? entry : entry?.address
    if (!address || isPrivateOrReservedIp(address)) {
      throw new UrlPolicyError('dns_private', `Hostname resolves to a private or reserved address: ${host}`)
    }
  }
  return parsed
}

function headerValue(headers: any, name: string): string | null {
  if (!headers) return null
  if (typeof headers.get === 'function') return headers.get(name)
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return String(headers[key])
  }
  return null
}

/**
 * Reads a response body incrementally and aborts as soon as the byte cap is exceeded.
 */
export async function readResponseBytes(
  response: any,
  maxBytes: number,
  controller?: AbortController
): Promise<Buffer> {
  const declaredLength = headerValue(response?.headers, 'content-length')
  if (declaredLength) {
    const numericLength = Number(declaredLength)
    if (Number.isFinite(numericLength) && numericLength > maxBytes) {
      try {
        await response.body?.cancel?.()
      } catch {}
      controller?.abort()
      throw new ResponseLimitError(maxBytes)
    }
  }

  const body = response?.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        total += value.byteLength
        if (total > maxBytes) {
          try {
            await reader.cancel()
          } catch {}
          controller?.abort()
          throw new ResponseLimitError(maxBytes)
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {}
    }
    return Buffer.concat(chunks, total)
  }

  if (typeof response?.arrayBuffer === 'function') {
    const arrayBuffer = await response.arrayBuffer()
    if (arrayBuffer.byteLength > maxBytes) throw new ResponseLimitError(maxBytes)
    return Buffer.from(arrayBuffer)
  }
  if (typeof response?.text === 'function') {
    const text = await response.text()
    const buffer = Buffer.from(text, 'utf8')
    if (buffer.byteLength > maxBytes) throw new ResponseLimitError(maxBytes)
    return buffer
  }
  if (typeof response?.json === 'function') {
    const text = JSON.stringify(await response.json())
    const buffer = Buffer.from(text, 'utf8')
    if (buffer.byteLength > maxBytes) throw new ResponseLimitError(maxBytes)
    return buffer
  }
  throw new Error('Unsupported response body')
}

export interface SafeFetchResult {
  url: string
  status: number
  ok: boolean
  headers: any
  body: Buffer
}

export interface FetchPublicResourceOptions extends ValidatePublicUrlOptions {
  maxBytes: number
  maxRedirects?: number
  headers?: Record<string, string>
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * Fetch wrapper with per-hop URL/DNS validation, manual redirects with a hop
 * limit, and a streamed byte cap.
 */
export async function fetchPublicResource(
  rawUrl: string,
  opts: FetchPublicResourceOptions
): Promise<SafeFetchResult> {
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available')
  if (!Number.isFinite(opts.maxBytes) || opts.maxBytes <= 0) throw new Error('maxBytes must be positive')

  const maxRedirects = Math.max(0, opts.maxRedirects ?? 5)
  let currentUrl = String(rawUrl || '')

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await assertSafePublicUrl(currentUrl, opts)
    const controller = new AbortController()
    const timeoutMs = opts.timeoutMs ?? 15_000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const response: any = await fetchImpl(url.href, {
        method: 'GET',
        redirect: 'manual',
        headers: opts.headers,
        signal: controller.signal
      })
      const status = Number(response?.status ?? 0)
      if (REDIRECT_STATUSES.has(status)) {
        const location = headerValue(response?.headers, 'location')
        try {
          await response.body?.cancel?.()
        } catch {}
        if (!location) {
          throw new UrlPolicyError('redirect_missing_location', 'Redirect response is missing a Location header')
        }
        if (hop >= maxRedirects) {
          throw new UrlPolicyError('too_many_redirects', 'Too many redirects')
        }
        currentUrl = new URL(location, url.href).href
        continue
      }

      const body = await readResponseBytes(response, opts.maxBytes, controller)
      return {
        url: url.href,
        status,
        ok: status >= 200 && status < 300,
        headers: response?.headers,
        body
      }
    } finally {
      clearTimeout(timer)
    }
  }

  throw new UrlPolicyError('too_many_redirects', 'Too many redirects')
}
