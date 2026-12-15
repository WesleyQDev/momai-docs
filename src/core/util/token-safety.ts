import type { BrandKit, DesignTokens } from '../types.ts'

/**
 * Strict, deterministic defaults used whenever a caller supplies invalid design tokens.
 * Valid built-in/custom tokens are kept verbatim by the sanitizers below so visual
 * output for legitimate templates does not change.
 */
export const DEFAULT_DESIGN_TOKENS: DesignTokens = {
  primary: '#111827',
  secondary: '#374151',
  accent: '#1F2937',
  surface: '#FFFFFF',
  surfaceAlt: '#F8FAFC',
  textPrimary: '#111827',
  textMuted: '#4B5563',
  border: '#D1D5DB',
  headingFont: 'Inter',
  bodyFont: 'Inter',
  monoFont: 'JetBrains Mono'
}

/**
 * Public, intentionally small CSS named-color allowlist. Named colors are converted
 * to their exact #RRGGBB representation so every rendering engine (CSS, SVG, Office,
 * PDF and ffmpeg) receives a value it understands.
 */
const SAFE_NAMED_COLORS: Record<string, string> = {
  black: '#000000',
  silver: '#C0C0C0',
  gray: '#808080',
  grey: '#808080',
  white: '#FFFFFF',
  maroon: '#800000',
  red: '#FF0000',
  purple: '#800080',
  fuchsia: '#FF00FF',
  magenta: '#FF00FF',
  green: '#008000',
  lime: '#00FF00',
  olive: '#808000',
  yellow: '#FFFF00',
  navy: '#000080',
  blue: '#0000FF',
  teal: '#008080',
  aqua: '#00FFFF',
  cyan: '#00FFFF',
  orange: '#FFA500',
  pink: '#FFC0CB',
  brown: '#A52A2A',
  gold: '#FFD700',
  indigo: '#4B0082',
  violet: '#EE82EE',
  coral: '#FF7F50',
  crimson: '#DC143C',
  darkblue: '#00008B',
  darkgreen: '#006400',
  darkgray: '#A9A9A9',
  darkgrey: '#A9A9A9',
  lightgray: '#D3D3D3',
  lightgrey: '#D3D3D3',
  lightblue: '#ADD8E6',
  steelblue: '#4682B4',
  slategray: '#708090',
  slategrey: '#708090'
}

const HEX_COLOR_RE = /^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/
const FONT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/

export function normalizeSafeColor(value: unknown): string {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (!raw) return ''
  if (HEX_COLOR_RE.test(raw)) return raw
  const named = SAFE_NAMED_COLORS[raw.toLowerCase()]
  return named || ''
}

export function isSafeColor(value: unknown): boolean {
  return normalizeSafeColor(value) !== ''
}

export function safeFontName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (!raw || !FONT_NAME_RE.test(raw)) return ''
  return raw
}

export function isSafeFontName(value: unknown): boolean {
  return safeFontName(value) !== ''
}

export function sanitizeDesignTokens(
  tokens?: Partial<DesignTokens> | null,
  fallback?: Partial<DesignTokens> | null
): DesignTokens {
  const input = (tokens && typeof tokens === 'object' ? tokens : {}) as Partial<DesignTokens>
  const fb = (fallback && typeof fallback === 'object' ? fallback : {}) as Partial<DesignTokens>
  const fallbackColor = (key: keyof DesignTokens) =>
    normalizeSafeColor(fb[key]) || (DEFAULT_DESIGN_TOKENS[key] as string)
  const fallbackFont = (key: keyof DesignTokens) =>
    safeFontName(fb[key]) || (DEFAULT_DESIGN_TOKENS[key] as string)

  return {
    primary: normalizeSafeColor(input.primary) || fallbackColor('primary'),
    secondary: normalizeSafeColor(input.secondary) || fallbackColor('secondary'),
    accent: normalizeSafeColor(input.accent) || fallbackColor('accent'),
    surface: normalizeSafeColor(input.surface) || fallbackColor('surface'),
    surfaceAlt: normalizeSafeColor(input.surfaceAlt) || fallbackColor('surfaceAlt'),
    textPrimary: normalizeSafeColor(input.textPrimary) || fallbackColor('textPrimary'),
    textMuted: normalizeSafeColor(input.textMuted) || fallbackColor('textMuted'),
    border: normalizeSafeColor(input.border) || fallbackColor('border'),
    headingFont: safeFontName(input.headingFont) || fallbackFont('headingFont'),
    bodyFont: safeFontName(input.bodyFont) || fallbackFont('bodyFont'),
    monoFont: safeFontName(input.monoFont) || fallbackFont('monoFont')
  }
}

/**
 * Escapes a token value for use in a CSS custom property / declaration. Valid tokens
 * only contain characters that pass through unchanged; anything else is CSS-escaped.
 */
export function escapeCssValue(value: unknown): string {
  const raw = String(value ?? '')
  let out = ''
  for (const ch of raw) {
    if (/^[#A-Za-z0-9 _.-]$/.test(ch)) {
      out += ch
    } else {
      const code = ch.codePointAt(0) ?? 0
      out += `\\${code.toString(16)} `
    }
  }
  return out
}

export function escapeXmlAttr(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// ---------------------------------------------------------------------------
// Image data URL validation and size caps (TD-02 / TD-05)
// ---------------------------------------------------------------------------

export const MAX_BRAND_LOGO_BYTES = 750 * 1024
export const MAX_BRAND_LOGO_DATA_URL_CHARS = Math.ceil(MAX_BRAND_LOGO_BYTES / 3) * 4 + 64
export const MAX_IMAGE_DATA_URL_CHARS = 8 * 1024 * 1024

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/]+={0,2})$/i

export interface ImageDataUrlOptions {
  maxChars?: number
  allowedMimes?: string[]
}

export interface ParsedImageDataUrl {
  mime: string
  base64: string
  dataUrl: string
}

function normalizeMimeLabel(raw: string): string {
  const lower = raw.toLowerCase()
  return lower === 'jpeg' ? 'jpg' : lower
}

export function parseImageDataUrl(
  value: unknown,
  opts: ImageDataUrlOptions = {}
): ParsedImageDataUrl | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw) return null
  const maxChars = opts.maxChars ?? MAX_IMAGE_DATA_URL_CHARS
  if (raw.length > maxChars) return null
  const match = IMAGE_DATA_URL_RE.exec(raw)
  if (!match) return null
  const mimeLabel = normalizeMimeLabel(match[1])
  if (opts.allowedMimes && opts.allowedMimes.length > 0) {
    const allowed = opts.allowedMimes.map(normalizeMimeLabel)
    if (!allowed.includes(mimeLabel)) return null
  }
  return {
    mime: mimeLabel,
    base64: match[2],
    dataUrl: raw
  }
}

export function sanitizeImageDataUrl(value: unknown, opts: ImageDataUrlOptions = {}): string {
  const parsed = parseImageDataUrl(value, opts)
  return parsed ? parsed.dataUrl : ''
}

export function isSafeImageDataUrl(value: unknown, opts: ImageDataUrlOptions = {}): boolean {
  return parseImageDataUrl(value, opts) !== null
}

export function sanitizeLogoDataUrl(value: unknown): string {
  return sanitizeImageDataUrl(value, { maxChars: MAX_BRAND_LOGO_DATA_URL_CHARS })
}

export function sanitizeBrandKit<T extends BrandKit>(kit: T): T {
  const safe: T = {
    ...kit,
    primaryColor: normalizeSafeColor(kit?.primaryColor),
    secondaryColor: normalizeSafeColor(kit?.secondaryColor),
    accentColor: normalizeSafeColor(kit?.accentColor),
    headingFont: safeFontName(kit?.headingFont),
    bodyFont: safeFontName(kit?.bodyFont)
  }
  if (kit && kit.logoDataUrl !== undefined) {
    const clean = sanitizeLogoDataUrl(kit.logoDataUrl)
    safe.logoDataUrl = clean || undefined
  }
  if (kit && kit.headerLogoDataUrl !== undefined) {
    const clean = sanitizeLogoDataUrl(kit.headerLogoDataUrl)
    safe.headerLogoDataUrl = clean || undefined
  }
  if (kit && kit.footerLogoDataUrl !== undefined) {
    const clean = sanitizeLogoDataUrl(kit.footerLogoDataUrl)
    safe.footerLogoDataUrl = clean || undefined
  }
  return safe
}

// ---------------------------------------------------------------------------
// Bounded ZIP extraction support (TD-05)
// ---------------------------------------------------------------------------

export interface UnzipLimits {
  maxEntries: number
  maxCompressedBytes: number
  maxEntryBytes: number
  maxTotalInflatedBytes: number
}

export const DEFAULT_BRAND_KIT_UNZIP_LIMITS: UnzipLimits = {
  maxEntries: 2000,
  maxCompressedBytes: 20 * 1024 * 1024,
  maxEntryBytes: 8 * 1024 * 1024,
  maxTotalInflatedBytes: 32 * 1024 * 1024
}

export interface UnzipEntryInfo {
  name: string
  size: number
  originalSize: number
  compression: number
}

/**
 * Produces a filter compatible with fflate's unzipSync that rejects archives
 * exceeding entry-count, per-entry or total-inflated-size limits before
 * decompression. Throwing from the filter aborts extraction immediately.
 */
export function createBoundedUnzipFilter(limits: UnzipLimits = DEFAULT_BRAND_KIT_UNZIP_LIMITS): {
  assertCompressedSize: (bytes: number) => void
  filter: (file: UnzipEntryInfo) => boolean
} {
  let entries = 0
  let totalInflated = 0
  return {
    assertCompressedSize(bytes: number) {
      if (!Number.isFinite(bytes) || bytes < 0 || bytes > limits.maxCompressedBytes) {
        throw new Error('Archive exceeds maximum compressed size.')
      }
    },
    filter(file: UnzipEntryInfo) {
      entries += 1
      if (entries > limits.maxEntries) {
        throw new Error('Archive exceeds maximum entry count.')
      }
      if (
        !file ||
        !Number.isFinite(file.originalSize) ||
        file.originalSize < 0 ||
        file.originalSize > limits.maxEntryBytes
      ) {
        throw new Error('Archive entry exceeds maximum inflated size.')
      }
      if (!Number.isFinite(file.size) || file.size < 0) {
        throw new Error('Archive entry has invalid compressed size.')
      }
      totalInflated += file.originalSize
      if (totalInflated > limits.maxTotalInflatedBytes) {
        throw new Error('Archive exceeds maximum total inflated size.')
      }
      return true
    }
  }
}
