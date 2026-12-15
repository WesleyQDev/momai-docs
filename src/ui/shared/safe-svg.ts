/**
 * Defense-in-depth SVG sanitizer for UI `dangerouslySetInnerHTML` sinks.
 *
 * The preview builders own token validation, but stored previews, imported
 * bundles and templates can carry arbitrary markup. Every SVG is parsed and
 * rewritten with an allowlist-oriented policy before it reaches the DOM:
 * scripting elements, foreignObject, event handlers, javascript: URLs, CSS
 * expressions and invalid design tokens are stripped.
 */

const FORBIDDEN_ELEMENTS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'link',
  'meta',
  'base',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'audio',
  'video',
  'canvas',
  'source',
  'track',
  'template',
  'style',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'discard',
  'handler',
  'listener'
])

const URL_ATTRIBUTES = new Set([
  'href',
  'xlink:href',
  'src',
  'action',
  'formaction',
  'poster',
  'background',
  'cite',
  'data'
])

const COLOR_ATTRIBUTES = new Set([
  'fill',
  'stroke',
  'color',
  'stop-color',
  'flood-color',
  'lighting-color',
  'solid-color'
])

const FONT_ATTRIBUTES = new Set(['font-family'])

const SAFE_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\(\s*[-+0-9.%\s,]+\)|url\(#[\w-]+\)|none|currentColor|transparent|[a-zA-Z]{3,20})$/i

const SAFE_FONT_RE = /^[a-zA-Z0-9\s,"'_-]{1,160}$/
const DANGEROUS_VALUE_RE = /(?:javascript|vbscript|data\s*:\s*text\/html|expression\s*\(|@import|behavior\s*:|-moz-binding)/i
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i
const SAFE_STYLE_VALUE_RE = /^[a-zA-Z0-9#%.,()\s'"-]+$/

export function isSafeSvgColorToken(value: string): boolean {
  const trimmed = String(value || '').trim()
  if (!trimmed) return false
  return SAFE_COLOR_RE.test(trimmed) && !DANGEROUS_VALUE_RE.test(trimmed)
}

export function sanitizeSvgColorToken(value: string, fallback = '#111827'): string {
  return isSafeSvgColorToken(value) ? String(value).trim() : fallback
}

function sanitizeUrlAttribute(value: string): string | null {
  const raw = String(value || '').trim()
  if (!raw) return null
  const compact = raw.replace(/[\u0000-\u0020]+/g, '')
  if (DANGEROUS_VALUE_RE.test(compact)) return null
  if (compact.startsWith('#')) return raw
  if (SAFE_DATA_IMAGE_RE.test(compact)) return raw
  // External URLs are not needed by document previews and would allow network
  // beacons or tracking pixels inside the extension renderer.
  return null
}

function sanitizeStyleAttribute(value: string): string {
  const declarations = String(value || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
  const safe: string[] = []
  for (const declaration of declarations) {
    const idx = declaration.indexOf(':')
    if (idx <= 0) continue
    const prop = declaration.slice(0, idx).trim().toLowerCase()
    const rawVal = declaration.slice(idx + 1).trim()
    if (!/^[a-z-]+$/.test(prop)) continue
    if (!rawVal || DANGEROUS_VALUE_RE.test(rawVal)) continue
    if (!SAFE_STYLE_VALUE_RE.test(rawVal)) continue
    if (COLOR_ATTRIBUTES.has(prop) || prop === 'background' || prop === 'background-color') {
      if (!isSafeSvgColorToken(rawVal)) continue
    }
    if (/url\s*\(/i.test(rawVal)) continue
    safe.push(`${prop}:${rawVal}`)
  }
  return safe.join(';')
}

function sanitizeAttributeName(name: string): string {
  return String(name || '').trim().toLowerCase()
}

function sanitizeElementAttributes(el: Element) {
  const attrs = Array.from(el.attributes || [])
  for (const attr of attrs) {
    const rawName = attr.name
    const name = sanitizeAttributeName(rawName)
    const value = attr.value
    if (!rawName || name.startsWith('on')) {
      el.removeAttribute(rawName)
      continue
    }
    if (name === 'style') {
      const cleaned = sanitizeStyleAttribute(value)
      if (cleaned) el.setAttribute(rawName, cleaned)
      else el.removeAttribute(rawName)
      continue
    }
    if (URL_ATTRIBUTES.has(name)) {
      const cleaned = sanitizeUrlAttribute(value)
      if (cleaned) el.setAttribute(rawName, cleaned)
      else el.removeAttribute(rawName)
      continue
    }
    if (COLOR_ATTRIBUTES.has(name)) {
      if (!isSafeSvgColorToken(value)) el.removeAttribute(rawName)
      continue
    }
    if (FONT_ATTRIBUTES.has(name)) {
      if (!SAFE_FONT_RE.test(String(value || '').trim())) el.removeAttribute(rawName)
      continue
    }
    if (name === 'class' || name === 'id' || name === 'data-*') {
      continue
    }
    if (DANGEROUS_VALUE_RE.test(String(value || ''))) {
      el.removeAttribute(rawName)
    }
  }
}

function sanitizeNode(node: Node) {
  const children = Array.from(node.childNodes || [])
  for (const child of children) {
    if (child.nodeType === 1) {
      const el = child as Element
      const tag = String(el.localName || el.nodeName || '').toLowerCase()
      if (FORBIDDEN_ELEMENTS.has(tag)) {
        el.parentNode?.removeChild(el)
        continue
      }
      sanitizeElementAttributes(el)
      sanitizeNode(el)
    } else if (child.nodeType === 8 || child.nodeType === 7) {
      // Comments and processing instructions are unnecessary in previews.
      node.removeChild(child)
    }
  }
}

function sanitizeSvgFallback(svg: string): string {
  // Conservative text-only fallback when DOMParser is unavailable. We reject
  // parsed markup instead of risking an unsanitized sink.
  return ''
}

export function sanitizeSvgMarkup(svg: string): string {
  const source = String(svg || '').trim()
  if (!source) return ''
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) return ''
  if (typeof DOMParser === 'undefined') return sanitizeSvgFallback(source)
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(source, 'image/svg+xml')
    if (!doc || doc.getElementsByTagName('parsererror').length > 0) return ''
    const root = doc.documentElement
    if (!root || String(root.localName || '').toLowerCase() !== 'svg') return ''
    sanitizeElementAttributes(root)
    sanitizeNode(root)
    const serialized = new XMLSerializer().serializeToString(root)
    return serialized.trim()
  } catch {
    return ''
  }
}
