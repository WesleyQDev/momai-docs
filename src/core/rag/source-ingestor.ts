import { createHash, randomUUID } from 'node:crypto'
import { strFromU8 } from 'fflate'
import { extractText as extractPdfText } from 'unpdf'
import type { ExtractedImageRef, HostBridge, SourceChunkRecord, SourceKind } from '../types.ts'
import type { LLMGateway } from '../llm/llm-gateway.ts'
import { normalizeLocale, type DocsLocale } from '../i18n.ts'
import { translateCore } from '../translate.ts'
import { unzipBounded } from './bounded-zip.ts'
import {
  fetchPublicResource,
  isSafePublicUrl,
  readResponseBytes,
  ResponseLimitError,
  UrlPolicyError
} from './url-policy.ts'

export {
  assertSafePublicUrl,
  fetchPublicResource,
  isPrivateOrReservedIp,
  isSafePublicUrl,
  parseSafePublicUrl
} from './url-policy.ts'
export { unzipBounded, ZipLimitError } from './bounded-zip.ts'

const MAX_CHUNK_CHARS = 1200
const CHUNK_OVERLAP = 150
const MAX_CHUNKS_PER_SOURCE = 600
const MAX_FETCH_BYTES = 4 * 1024 * 1024
export const MAX_SOURCE_FILE_BYTES = 20 * 1024 * 1024

function isBlockedUrlFailure(err: unknown): boolean {
  return err instanceof UrlPolicyError || err instanceof ResponseLimitError
}

function isRetryableFetchFailure(err: unknown): boolean {
  if (err instanceof ResponseLimitError) return false
  if (err instanceof UrlPolicyError) return err.code === 'dns_failed'
  return true
}

async function fetchPublicResourceWithRetry(
  rawUrl: string,
  opts: Parameters<typeof fetchPublicResource>[1],
  locale: DocsLocale,
  attempts = 3
) {
  let lastErr: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fetchPublicResource(rawUrl, opts)
    } catch (err) {
      lastErr = err
      if (!isRetryableFetchFailure(err) || attempt === attempts - 1) break
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)))
    }
  }
  if (lastErr instanceof Error && !isBlockedUrlFailure(lastErr)) {
    const cause = (lastErr as Error & { cause?: { code?: string; message?: string } }).cause
    const detail = cause?.code || cause?.message
    const base = translateCore(locale, 'Falha ao acessar a URL. Tente novamente.')
    throw new Error(detail ? `${base} (${String(detail)})` : base)
  }
  throw lastErr
}

export function decodeBase64Bounded(
  raw: string,
  maxBytes = MAX_SOURCE_FILE_BYTES
): { base64: string; buffer: Buffer } {
  const base64 = String(raw || '')
    .replace(/^data:[^,]*;base64,/i, '')
    .replace(/\s+/g, '')
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const estimatedBytes = Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
  if (estimatedBytes > maxBytes) {
    throw new Error(`Decoded payload exceeds the ${maxBytes} byte limit`)
  }
  return { base64, buffer: Buffer.from(base64, 'base64') }
}

function imageMimeForExtension(ext: string): string {
  const normalized = String(ext || '').toLowerCase()
  if (normalized === 'png') return 'image/png'
  if (normalized === 'webp') return 'image/webp'
  return 'image/jpeg'
}

function normalizeImageExtension(extRaw: string, mimeRaw: string): string {
  const ext = String(extRaw || '').toLowerCase().replace(/^\./, '')
  if (['png', 'jpg', 'jpeg', 'webp'].includes(ext)) return ext
  const mime = String(mimeRaw || '').toLowerCase()
  if (mime === 'image/png') return 'png'
  if (mime === 'image/webp') return 'webp'
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpg'
  return 'png'
}

async function writeExtractedImage(
  bridge: HostBridge,
  relPath: string,
  bytes: Uint8Array
): Promise<boolean> {
  try {
    const result = await bridge.sessionFiles.write(relPath, bytes)
    return !result || result.ok !== false
  } catch {
    return false
  }
}

export function sanitizeUntrustedText(raw: string): string {
  return String(raw || '')
    .replace(/\u0000/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .trim()
}

export function sanitizeSvgMarkup(svg: string): string {
  return String(svg || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '')
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

const HTML_ENTITY_MAP: Record<string, string> = {
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  laquo: '\u00ab',
  raquo: '\u00bb',
  lsaquo: '\u2039',
  rsaquo: '\u203a',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  bull: '\u2022',
  middot: '\u00b7',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  deg: '\u00b0',
  ordf: '\u00aa',
  ordm: '\u00ba',
  plusmn: '\u00b1',
  times: '\u00d7',
  divide: '\u00f7',
  frac12: '\u00bd',
  frac14: '\u00bc',
  frac34: '\u00be',
  sup1: '\u00b9',
  sup2: '\u00b2',
  sup3: '\u00b3',
  micro: '\u00b5',
  para: '\u00b6',
  sect: '\u00a7',
  acute: '\u00b4',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  aacute: '\u00e1',
  agrave: '\u00e0',
  acirc: '\u00e2',
  atilde: '\u00e3',
  auml: '\u00e4',
  eacute: '\u00e9',
  egrave: '\u00e8',
  ecirc: '\u00ea',
  euml: '\u00eb',
  iacute: '\u00ed',
  igrave: '\u00ec',
  icirc: '\u00ee',
  iuml: '\u00ef',
  oacute: '\u00f3',
  ograve: '\u00f2',
  ocirc: '\u00f4',
  otilde: '\u00f5',
  ouml: '\u00f6',
  uacute: '\u00fa',
  ugrave: '\u00f9',
  ucirc: '\u00fb',
  uuml: '\u00fc',
  ccedil: '\u00e7',
  ntilde: '\u00f1',
  Aacute: '\u00c1',
  Agrave: '\u00c0',
  Acirc: '\u00c2',
  Atilde: '\u00c3',
  Auml: '\u00c4',
  Eacute: '\u00c9',
  Egrave: '\u00c8',
  Ecirc: '\u00ca',
  Euml: '\u00cb',
  Iacute: '\u00cd',
  Oacute: '\u00d3',
  Ocirc: '\u00d4',
  Otilde: '\u00d5',
  Uacute: '\u00da',
  Ccedil: '\u00c7',
  Ntilde: '\u00d1'
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code =
        entity[1]?.toLowerCase() === 'x'
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10)
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code)
        } catch {
          return match
        }
      }
      return match
    }
    const mapped = HTML_ENTITY_MAP[entity] ?? HTML_ENTITY_MAP[entity.toLowerCase()]
    return mapped !== undefined ? mapped : match
  })
}

function htmlToPlainText(html: string): { title: string; text: string } {
  const raw = String(html || '')
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    : ''
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(
      /<(script|style|noscript|template|svg|canvas|iframe|form|button|select|option|textarea|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      ' '
    )
    .replace(/<\/?(?:script|style|noscript|template|svg|canvas|iframe|form|button|select|option|textarea|nav|header|footer|aside)\b[^>]*>/gi, ' ')
    .replace(/<\/(?:p|div|h1|h2|h3|h4|h5|h6|li|tr|section|article|blockquote|pre|dt|dd|table|ul|ol)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  const decoded = decodeHtmlEntities(cleaned)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const chromeLine =
    /^(?:home|in[ií]cio|menu|buscar|assinar|entrar|cadastre-se|compartilhar|salvar|imprimir|voltar|remover an[uú]ncios|publicidade|an[uú]ncio|a\+|a-|1x|conte[uú]do feito por humanos)$/i
  const lines: string[] = []
  for (const rawLine of decoded.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.length <= 2 && !/[\p{L}\p{N}]/u.test(line)) continue
    if (chromeLine.test(line)) continue
    if (lines.length > 0 && lines[lines.length - 1] === line) continue
    lines.push(line)
  }
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return { title, text }
}

export interface ExtractedSection {
  locator: string
  sectionTitle: string
  timestamp?: string
  text: string
}

export interface IngestedSourcePayload {
  title: string
  contentHash: string
  sections: ExtractedSection[]
  totalChars: number
  pageCount?: number
  summary: string
  extractedImages: ExtractedImageRef[]
}

async function extractPdfSections(buffer: Buffer, locale: DocsLocale): Promise<{ sections: ExtractedSection[]; pageCount: number }> {
  const tr = (text: string, vars?: Record<string, string | number>) => translateCore(locale, text, vars)
  const res = await extractPdfText(new Uint8Array(buffer), { mergePages: false })
  const pages = Array.isArray(res.text) ? res.text : [String(res.text || '')]
  const sections: ExtractedSection[] = []
  pages.forEach((pageText, idx) => {
    const clean = sanitizeUntrustedText(pageText)
    if (clean) {
      sections.push({
        locator: `p. ${idx + 1}`,
        sectionTitle: tr('Página {number}', { number: idx + 1 }),
        text: clean
      })
    }
  })
  return { sections, pageCount: res.totalPages || pages.length }
}

async function extractDocxSections(
  buffer: Buffer,
  projectId: string,
  sourceId: string,
  sourceTitle: string,
  bridge?: HostBridge,
  locale?: DocsLocale
): Promise<{ sections: ExtractedSection[]; images: ExtractedImageRef[] }> {
  const resolvedLocale = normalizeLocale(locale)
  const tr = (text: string, vars?: Record<string, string | number>) => translateCore(resolvedLocale, text, vars)
  const files = unzipBounded(buffer)
  const docXml = files['word/document.xml']
  const sections: ExtractedSection[] = []
  const images: ExtractedImageRef[] = []

  if (docXml) {
    const xml = strFromU8(docXml)
    let currentTitle = tr('Documento')
    let bufferParagraphs: string[] = []
    let sectionIdx = 1

    for (const para of xml.split(/<\/w:p>/i)) {
      const isHeading = /w:pStyle[^>]*w:val=["']Heading(\d)|Título/i.test(para)
      const runs = para.match(/<w:t[^>]*>([^<]*)<\/w:t>/g)
      if (!runs) continue
      const text = decodeXmlEntities(runs.map((r) => r.replace(/<[^>]+>/g, '')).join('')).trim()
      if (!text) continue

      if (isHeading && bufferParagraphs.length > 0) {
        sections.push({
          locator: tr('Seção {number}', { number: sectionIdx++ }),
          sectionTitle: currentTitle,
          text: bufferParagraphs.join('\n\n')
        })
        bufferParagraphs = []
        currentTitle = text
      } else if (isHeading) {
        currentTitle = text
      } else {
        bufferParagraphs.push(text)
      }
    }
    if (bufferParagraphs.length > 0) {
      sections.push({
        locator: tr('Seção {number}', { number: sectionIdx }),
        sectionTitle: currentTitle,
        text: bufferParagraphs.join('\n\n')
      })
    }
  }

  if (bridge) {
    for (const [entryPath, bytes] of Object.entries(files)) {
      const match = /^word\/media\/([^/]+\.(png|jpe?g|webp))$/i.exec(entryPath)
      if (!match || bytes.byteLength > 2 * 1024 * 1024) continue
      const imgId = `img-${randomUUID().slice(0, 8)}`
      const safeName = match[1].replace(/[^a-zA-Z0-9._-]/g, '_')
      const relPath = `sources/${projectId}/${sourceId}/${imgId}-${safeName}`
      if (!(await writeExtractedImage(bridge, relPath, bytes))) continue
      images.push({
        id: imgId,
        sourceId,
        sourceTitle,
        relativePath: relPath,
        mimeType: imageMimeForExtension(match[2]),
        caption: tr('Imagem extraída de {title}', { title: sourceTitle })
      })
      if (images.length >= 12) break
    }
  }

  return { sections, images }
}

async function extractPptxSections(
  buffer: Buffer,
  projectId: string,
  sourceId: string,
  sourceTitle: string,
  bridge?: HostBridge,
  locale?: DocsLocale
): Promise<{ sections: ExtractedSection[]; pageCount: number; images: ExtractedImageRef[] }> {
  const resolvedLocale = normalizeLocale(locale)
  const tr = (text: string, vars?: Record<string, string | number>) => translateCore(resolvedLocale, text, vars)
  const files = unzipBounded(buffer)
  const slideKeys = Object.keys(files)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml/i.exec(a)?.[1] || 0)
      const nb = Number(/slide(\d+)\.xml/i.exec(b)?.[1] || 0)
      return na - nb
    })

  const sections: ExtractedSection[] = []
  const images: ExtractedImageRef[] = []

  slideKeys.forEach((key, idx) => {
    const xml = strFromU8(files[key])
    const texts = (xml.match(/<a:t[^>]*>([^<]*)<\/a:t>/g) || [])
      .map((t) => decodeXmlEntities(t.replace(/<[^>]+>/g, '')).trim())
      .filter(Boolean)
    if (texts.length > 0) {
      sections.push({
        locator: `Slide ${idx + 1}`,
        sectionTitle: texts[0].slice(0, 80),
        text: texts.join('\n')
      })
    }
  })

  if (bridge) {
    for (const [entryPath, bytes] of Object.entries(files)) {
      const match = /^ppt\/media\/([^/]+\.(png|jpe?g|webp))$/i.exec(entryPath)
      if (!match || bytes.byteLength > 2 * 1024 * 1024) continue
      const imgId = `img-${randomUUID().slice(0, 8)}`
      const safeName = match[1].replace(/[^a-zA-Z0-9._-]/g, '_')
      const relPath = `sources/${projectId}/${sourceId}/${imgId}-${safeName}`
      if (!(await writeExtractedImage(bridge, relPath, bytes))) continue
      images.push({
        id: imgId,
        sourceId,
        sourceTitle,
        relativePath: relPath,
        mimeType: imageMimeForExtension(match[2]),
        caption: tr('Imagem extraída de {title}', { title: sourceTitle })
      })
      if (images.length >= 12) break
    }
  }

  return { sections, pageCount: slideKeys.length, images }
}

function extractXlsxSections(buffer: Buffer, locale: DocsLocale): ExtractedSection[] {
  const tr = (text: string, vars?: Record<string, string | number>) => translateCore(locale, text, vars)
  const files = unzipBounded(buffer)
  const sharedXml = files['xl/sharedStrings.xml']
  const shared = sharedXml
    ? (strFromU8(sharedXml).match(/<t[^>]*>([^<]*)<\/t>/g) || []).map((m) =>
        decodeXmlEntities(m.replace(/<[^>]+>/g, ''))
      )
    : []
  const sheetKeys = Object.keys(files)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort()

  const sections: ExtractedSection[] = []
  sheetKeys.forEach((key, idx) => {
    const xml = strFromU8(files[key])
    const rows: string[] = []
    for (const row of xml.split(/<\/row>/i)) {
      const cells = row.match(/<c[^>]*>[\s\S]*?<\/c>/g)
      if (!cells) continue
      const vals: string[] = []
      for (const c of cells) {
        const vMatch = /<v>([^<]*)<\/v>/.exec(c)
        if (!vMatch) continue
        if (c.includes('t="s"') && shared[Number(vMatch[1])] !== undefined) {
          vals.push(shared[Number(vMatch[1])])
        } else {
          vals.push(decodeXmlEntities(vMatch[1]))
        }
      }
      if (vals.length > 0) rows.push(`| ${vals.join(' | ')} |`)
    }
    if (rows.length > 0) {
      sections.push({
        locator: tr('Aba {number}', { number: idx + 1 }),
        sectionTitle: tr('Planilha {number}', { number: idx + 1 }),
        text: rows.join('\n')
      })
    }
  })
  return sections
}

function extractMarkdownSections(text: string, locale: DocsLocale): ExtractedSection[] {
  const tr = (text: string, vars?: Record<string, string | number>) => translateCore(locale, text, vars)
  const lines = sanitizeUntrustedText(text).split(/\r?\n/)
  const sections: ExtractedSection[] = []
  let currentTitle = tr('Introdução')
  let buf: string[] = []
  let idx = 1
  for (const line of lines) {
    const h = /^#{1,4}\s+(.+)$/.exec(line)
    if (h) {
      if (buf.length > 0) {
        sections.push({ locator: tr('Seção {number}', { number: idx++ }), sectionTitle: currentTitle, text: buf.join('\n').trim() })
        buf = []
      }
      currentTitle = h[1].trim()
    } else {
      buf.push(line)
    }
  }
  if (buf.length > 0) {
    sections.push({ locator: tr('Seção {number}', { number: idx }), sectionTitle: currentTitle, text: buf.join('\n').trim() })
  }
  return sections.filter((s) => s.text.length > 0)
}

export type ChunkSectionsResult = SourceChunkRecord[] & {
  /** True when the source exceeded MAX_CHUNKS_PER_SOURCE and trailing text was omitted. */
  truncated: boolean
}

export function chunkSections(opts: {
  projectId: string
  sourceId: string
  sourceTitle: string
  sections: ExtractedSection[]
  maxChunkChars?: number
}): ChunkSectionsResult {
  const maxChars = opts.maxChunkChars || MAX_CHUNK_CHARS
  const records: SourceChunkRecord[] = []
  let chunkIndex = 0
  let truncated = false

  const makeRecord = (sec: ExtractedSection, text: string): SourceChunkRecord => ({
    id: `${opts.sourceId}#${chunkIndex}`,
    projectId: opts.projectId,
    sourceId: opts.sourceId,
    sourceTitle: opts.sourceTitle,
    chunkIndex: chunkIndex++,
    pageOrSlide: sec.locator,
    timestamp: sec.timestamp,
    sectionTitle: sec.sectionTitle,
    text,
    contentHash: createHash('sha256').update(text).digest('hex')
  })

  for (const sec of opts.sections) {
    const text = sec.text.trim()
    if (!text) continue
    if (records.length >= MAX_CHUNKS_PER_SOURCE) {
      truncated = true
      break
    }
    if (text.length <= maxChars) {
      records.push(makeRecord(sec, text))
      continue
    }

    let start = 0
    while (start < text.length) {
      if (records.length >= MAX_CHUNKS_PER_SOURCE) {
        truncated = true
        break
      }
      let end = Math.min(text.length, start + maxChars)
      if (end < text.length) {
        const slice = text.slice(start, end)
        const breakAt = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('\n'), slice.lastIndexOf('. '))
        if (breakAt > maxChars * 0.45) {
          end = start + breakAt + 1
        }
      }
      const chunkText = text.slice(start, end).trim()
      if (chunkText) {
        records.push(makeRecord(sec, chunkText))
      }
      if (end >= text.length) break
      start = Math.max(start + 1, end - CHUNK_OVERLAP)
    }
    if (truncated) break
  }

  if (truncated) {
    for (const record of records) record.sourceTruncated = true
  }
  const result = records as ChunkSectionsResult
  Object.defineProperty(result, 'truncated', {
    value: truncated,
    enumerable: false,
    writable: false,
    configurable: true
  })
  return result
}

export async function ingestSource(opts: {
  projectId: string
  sourceId: string
  kind: SourceKind
  title?: string
  fileName?: string
  mimeType?: string
  contentBase64?: string
  text?: string
  url?: string
  locale?: string
  llm?: LLMGateway
  bridge?: HostBridge
}): Promise<IngestedSourcePayload> {
  const locale = normalizeLocale(opts.locale)
  const title = (opts.title || opts.fileName || opts.url || translateCore(locale, 'Fonte sem título')).trim()
  let sections: ExtractedSection[] = []
  let pageCount: number | undefined
  let extractedImages: ExtractedImageRef[] = []

  if (opts.kind === 'text') {
    sections = extractMarkdownSections(opts.text || '', locale)
  } else if (opts.kind === 'url') {
    if (!opts.url || !isSafePublicUrl(opts.url)) {
      throw new Error(translateCore(locale, 'URL inválida ou endereço privado/local bloqueado por segurança.'))
    }
    let res
    try {
      res = await fetchPublicResourceWithRetry(
        opts.url,
        {
          maxBytes: MAX_FETCH_BYTES,
          headers: {
            'User-Agent': 'Mozilla/5.0 MomAI-Docs/1.0',
            Accept: 'text/html,application/xhtml+xml,application/pdf,*/*;q=0.8'
          },
          timeoutMs: 15_000
        },
        locale
      )
    } catch (err) {
      if (isBlockedUrlFailure(err)) {
        throw new Error(translateCore(locale, 'URL inválida ou endereço privado/local bloqueado por segurança.'))
      }
      throw err
    }
    if (!res.ok) throw new Error(translateCore(locale, 'Falha ao acessar URL (HTTP {status})', { status: res.status }))
    const contentType = String(
      (typeof res.headers?.get === 'function' ? res.headers.get('content-type') : undefined) ||
        res.headers?.['content-type'] ||
        res.headers?.['Content-Type'] ||
        ''
    ).toLowerCase()
    const isPdf =
      res.body.subarray(0, 5).toString('ascii') === '%PDF-' ||
      contentType.includes('application/pdf') ||
      /\.pdf(?:[?#]|$)/i.test(opts.url)
    if (isPdf) {
      const pdf = await extractPdfSections(res.body, locale)
      sections = pdf.sections
      pageCount = pdf.pageCount
    } else {
      const rawText = res.body.toString('utf8')
      const looksLikeHtml =
        contentType.includes('html') ||
        contentType.includes('xml') ||
        /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(rawText.slice(0, 2048)) ||
        /<(?:article|main|p|div|h1)\b/i.test(rawText.slice(0, 4096))
      if (looksLikeHtml) {
        const parsed = htmlToPlainText(rawText)
        sections = extractMarkdownSections(parsed.text, locale)
      } else {
        sections = extractMarkdownSections(rawText, locale)
      }
    }
  } else if (opts.kind === 'youtube') {
    if (!opts.url || !isSafePublicUrl(opts.url)) {
      throw new Error(translateCore(locale, 'URL do YouTube inválida.'))
    }
    let res
    try {
      res = await fetchPublicResourceWithRetry(
        opts.url,
        {
          maxBytes: MAX_FETCH_BYTES,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept-Language': `${locale},en;q=0.8`
          },
          timeoutMs: 15_000
        },
        locale
      )
    } catch (err) {
      if (isBlockedUrlFailure(err)) {
        throw new Error(translateCore(locale, 'URL do YouTube inválida.'))
      }
      throw err
    }
    if (!res.ok) throw new Error(translateCore(locale, 'Falha ao abrir vídeo do YouTube (HTTP {status})', { status: res.status }))
    const html = res.body.toString('utf8')
    const captionMatch = /"captionTracks":\s*(\[[\s\S]*?\])/.exec(html)
    let transcriptText = ''
    if (captionMatch) {
      try {
        const tracks = JSON.parse(captionMatch[1]) as Array<{ baseUrl?: string; languageCode?: string }>
        const track =
          tracks.find((t) => t.languageCode?.startsWith(locale.split('-')[0])) ||
          tracks.find((t) => t.languageCode?.startsWith('en')) ||
          tracks.find((t) => t.languageCode?.startsWith('pt')) ||
          tracks[0]
        if (track?.baseUrl && isSafePublicUrl(track.baseUrl)) {
          const capRes = await fetchPublicResource(track.baseUrl, {
            maxBytes: MAX_FETCH_BYTES,
            timeoutMs: 10_000
          })
          if (capRes.ok) {
            const capXml = capRes.body.toString('utf8')
            const lines: string[] = []
            for (const m of capXml.matchAll(/<text start="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g)) {
              const sec = Math.floor(Number(m[1]) || 0)
              const mm = String(Math.floor(sec / 60)).padStart(2, '0')
              const ss = String(sec % 60).padStart(2, '0')
              const txt = decodeXmlEntities(m[2].replace(/<[^>]+>/g, '')).trim()
              if (txt) lines.push(`[${mm}:${ss}] ${txt}`)
            }
            transcriptText = lines.join('\n')
          }
        }
      } catch {}
    }
    if (!transcriptText) {
      const descMatch = /"shortDescription":"([\s\S]*?)"/.exec(html)
      transcriptText = descMatch ? descMatch[1].replace(/\\n/g, '\n') : htmlToPlainText(html).text
    }
    sections = extractMarkdownSections(transcriptText, locale)
  } else if (opts.kind === 'file') {
    const { base64: rawB64, buffer } = decodeBase64Bounded(String(opts.contentBase64 || ''))
    const ext = ((opts.fileName || '').split('.').pop() || '').toLowerCase()
    const mime = (opts.mimeType || '').toLowerCase()

    if (ext === 'pdf' || mime.includes('pdf')) {
      const pdf = await extractPdfSections(buffer, locale)
      sections = pdf.sections
      pageCount = pdf.pageCount
    } else if (ext === 'docx' || mime.includes('wordprocessingml')) {
      const docxRes = await extractDocxSections(buffer, opts.projectId, opts.sourceId, title, opts.bridge, locale)
      sections = docxRes.sections
      extractedImages = docxRes.images
    } else if (ext === 'pptx' || mime.includes('presentationml')) {
      const pptxRes = await extractPptxSections(buffer, opts.projectId, opts.sourceId, title, opts.bridge, locale)
      sections = pptxRes.sections
      pageCount = pptxRes.pageCount
      extractedImages = pptxRes.images
    } else if (ext === 'xlsx' || mime.includes('spreadsheetml')) {
      sections = extractXlsxSections(buffer, locale)
    } else if (['png', 'jpg', 'jpeg', 'webp'].includes(ext) || mime.startsWith('image/')) {
      if (opts.bridge) {
        const imageExt = normalizeImageExtension(ext, mime)
        const relPath = `sources/${opts.projectId}/${opts.sourceId}/original.${imageExt}`
        if (await writeExtractedImage(opts.bridge, relPath, buffer)) {
          extractedImages.push({
            id: `img-${randomUUID().slice(0, 8)}`,
            sourceId: opts.sourceId,
            sourceTitle: title,
            relativePath: relPath,
            mimeType: mime.startsWith('image/') ? mime : imageMimeForExtension(imageExt),
            caption: title
          })
        }
      }
      if (opts.llm) {
        const ocr = await opts.llm.analyzeImage({
          imageBase64: rawB64,
          prompt: 'Transcribe all visible text faithfully and describe relevant tables or charts.'
        })
        if (ocr.text.trim()) {
          sections = [{ locator: translateCore(locale, 'Imagem (OCR)'), sectionTitle: title, text: ocr.text.trim() }]
        } else {
          sections = [{
            locator: translateCore(locale, 'Imagem'),
            sectionTitle: title,
            text: `[${translateCore(locale, 'Imagem anexada: {title}. O modelo ativo não possui visão para OCR automático.', { title })}]`
          }]
        }
      }
    } else if (['mp3', 'wav', 'ogg', 'm4a', 'mp4', 'webm'].includes(ext) || mime.startsWith('audio/') || mime.startsWith('video/')) {
      const baseUrl = (process.env.MOMAI_API_URL || 'http://127.0.0.1:8050').replace(/\/$/, '')
      const res = await fetch(`${baseUrl}/voice/quick-transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Token': process.env.MOMAI_SESSION_TOKEN || ''
        },
        body: JSON.stringify({ audioBase64: rawB64, fileName: opts.fileName }),
        signal: AbortSignal.timeout(60_000)
      }).catch(() => null)
      let data: { text?: string } = {}
      if (res && res.ok) {
        try {
          const bytes = await readResponseBytes(res, MAX_FETCH_BYTES)
          data = JSON.parse(bytes.toString('utf8')) as { text?: string }
        } catch {
          data = {}
        }
      }
      const transcribed = String(data.text || '').trim()
      if (!transcribed) {
        throw new Error(translateCore(locale, 'Transcrição de áudio/vídeo indisponível no momento (sidecar de voz inativo).'))
      }
      sections = extractMarkdownSections(transcribed, locale)
    } else {
      sections = extractMarkdownSections(buffer.toString('utf8'), locale)
    }
  }

  const fullText = sections.map((s) => s.text).join('\n\n')
  if (!fullText.trim()) {
    throw new Error(translateCore(locale, 'Não foi possível extrair texto legível da fonte "{title}".', { title }))
  }

  const contentHash = createHash('sha256').update(fullText).digest('hex')
  const summary = fullText.replace(/\s+/g, ' ').trim().slice(0, 280)

  return {
    title,
    contentHash,
    sections,
    totalChars: fullText.length,
    pageCount,
    summary,
    extractedImages
  }
}
