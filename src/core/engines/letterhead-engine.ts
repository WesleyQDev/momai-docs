import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import type { VisualQAReport } from '../types.ts'
import { runVisualQA, type VisualPageMetric } from '../qa/visual-qa.ts'
import { normalizeLocale, type DocsLocale } from '../i18n.ts'
import { translateCore } from '../translate.ts'

export interface LetterheadAnalysis {
  format: 'docx' | 'pdf'
  pageCount: number
  detectedPlaceholders: string[]
  safeZone: {
    topMarginPt: number
    bottomMarginPt: number
    leftMarginPt: number
    rightMarginPt: number
  }
}

const FIELD_PATTERN = /\{\{([a-zA-Z0-9_.-]+)\}\}|\[([A-Z0-9_ ]{2,40})\]|_{4,}/g
const EXPLICIT_FIELD_PATTERN = /\{\{([a-zA-Z0-9_.-]+)\}\}|\[([A-Z0-9_ ]{2,40})\]/g

export const LETTERHEAD_MAX_FILE_BYTES = 20 * 1024 * 1024

export interface BoundedZipLimits {
  maxCompressedBytes?: number
  maxEntries?: number
  maxEntryBytes?: number
  maxTotalBytes?: number
}

const DEFAULT_ZIP_LIMITS: Required<BoundedZipLimits> = {
  maxCompressedBytes: LETTERHEAD_MAX_FILE_BYTES,
  maxEntries: 512,
  maxEntryBytes: 20 * 1024 * 1024,
  maxTotalBytes: 48 * 1024 * 1024
}

/**
 * Bounded ZIP decompression used by the letterhead and bundle parsers.
 * Rejects archives whose compressed input, entry count, per-entry size or
 * total inflated size exceeds the configured caps before inflating them.
 */
export function boundedUnzipSync(
  input: Uint8Array | Buffer,
  limits: BoundedZipLimits = {},
  errorMessage = 'Arquivo compactado inválido ou acima do limite permitido.'
): Record<string, Uint8Array> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  const maxCompressedBytes = limits.maxCompressedBytes ?? DEFAULT_ZIP_LIMITS.maxCompressedBytes
  const maxEntries = limits.maxEntries ?? DEFAULT_ZIP_LIMITS.maxEntries
  const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_ZIP_LIMITS.maxEntryBytes
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_ZIP_LIMITS.maxTotalBytes

  if (bytes.byteLength > maxCompressedBytes) throw new Error(errorMessage)

  let entryCount = 0
  let totalBytes = 0
  try {
    return unzipSync(bytes, {
      filter: (file) => {
        entryCount += 1
        if (entryCount > maxEntries) throw new Error(errorMessage)
        if (file.originalSize > maxEntryBytes) throw new Error(errorMessage)
        totalBytes += file.originalSize
        if (totalBytes > maxTotalBytes) throw new Error(errorMessage)
        return true
      }
    })
  } catch (err) {
    if (err instanceof Error && err.message === errorMessage) throw err
    throw new Error(errorMessage)
  }
}

export function decodeBase64WithLimit(
  input: string,
  maxBytes: number,
  errorMessage = 'Arquivo acima do limite de tamanho permitido.'
): Buffer {
  const raw = String(input || '')
    .trim()
    .replace(/^data:[^;]+;base64,/i, '')
  const maxChars = Math.ceil(maxBytes / 3) * 4 + 4
  if (raw.length > maxChars) throw new Error(errorMessage)
  const buf = Buffer.from(raw, 'base64')
  if (buf.byteLength > maxBytes) throw new Error(errorMessage)
  return buf
}

function assertLetterheadFileSize(buffer: Buffer, locale?: DocsLocale): void {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(translateCore(normalizeLocale(locale), 'Arquivo de timbrado inválido.'))
  }
  if (buffer.byteLength > LETTERHEAD_MAX_FILE_BYTES) {
    throw new Error(translateCore(normalizeLocale(locale), 'Arquivo de timbrado acima do limite de tamanho permitido.'))
  }
}

export function computePdfSafeZone(width: number, height: number): {
  topMarginPt: number
  bottomMarginPt: number
  leftMarginPt: number
  rightMarginPt: number
} {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 595.28
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 841.89
  const clamp = (value: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, value)))
  const horizontal = clamp(safeWidth * 0.1, 24, safeWidth * 0.25)
  return {
    topMarginPt: clamp(safeHeight * 0.14, 36, safeHeight * 0.3),
    bottomMarginPt: clamp(safeHeight * 0.1, 24, safeHeight * 0.25),
    leftMarginPt: horizontal,
    rightMarginPt: horizontal
  }
}

function escapeXml(val: string): string {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function decodeXmlText(raw: string): string {
  return String(raw || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function toWinAnsiSafe(text: string): string {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2013|\u2014/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, ' ')
}

interface DocxTextRun {
  start: number
  end: number
  openTag: string
  decoded: string
}

function extractDocxRuns(paragraphXml: string): DocxTextRun[] {
  const runs: DocxTextRun[] = []
  const runRe = /<w:t\b([^>]*)>([\s\S]*?)<\/w:t>/gi
  let match: RegExpExecArray | null
  while ((match = runRe.exec(paragraphXml)) !== null) {
    const full = match[0]
    const openEnd = full.indexOf('>')
    runs.push({
      start: match.index,
      end: runRe.lastIndex,
      openTag: openEnd >= 0 ? full.slice(0, openEnd + 1) : '<w:t>',
      decoded: decodeXmlText(match[2])
    })
  }
  return runs
}

function extractDocxPlainText(xml: string): string {
  const paragraphs: string[] = []
  for (const paragraph of xml.split(/<\/w:p>/i)) {
    const runs = extractDocxRuns(paragraph)
    if (runs.length > 0) paragraphs.push(runs.map((r) => r.decoded).join(''))
  }
  return paragraphs.join('\n')
}

/**
 * Applies a token replacement over the concatenated text of all `<w:t>` runs
 * in a paragraph, so placeholders split across runs are still found without
 * matching XML tags or attributes.
 */
function transformParagraphRuns(
  paragraphXml: string,
  pattern: RegExp,
  resolver: (match: RegExpExecArray) => string | null
): string {
  const runs = extractDocxRuns(paragraphXml)
  if (runs.length === 0) return paragraphXml
  const combined = runs.map((r) => r.decoded).join('')
  if (!combined) return paragraphXml

  const charRun: number[] = []
  for (let runIdx = 0; runIdx < runs.length; runIdx++) {
    for (let i = 0; i < runs[runIdx].decoded.length; i++) charRun.push(runIdx)
  }

  const newTexts = runs.map(() => '')
  const copyRange = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const ri = charRun[i]
      if (ri !== undefined) newTexts[ri] += combined[i]
    }
  }

  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  const tokenRe = new RegExp(pattern.source, flags)
  let last = 0
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(combined)) !== null) {
    if (match[0].length === 0) {
      tokenRe.lastIndex += 1
      continue
    }
    copyRange(last, match.index)
    const replacement = resolver(match)
    if (replacement === null) {
      copyRange(match.index, match.index + match[0].length)
    } else {
      const ri = charRun[match.index] ?? 0
      newTexts[ri] += replacement
    }
    last = match.index + match[0].length
  }
  copyRange(last, combined.length)

  let out = ''
  let prev = 0
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    out += paragraphXml.slice(prev, run.start)
    if (newTexts[i] === run.decoded) {
      out += paragraphXml.slice(run.start, run.end)
    } else {
      let openTag = run.openTag
      if (/(^\s|\s$)/.test(newTexts[i]) && !/xml:space\s*=/.test(openTag)) {
        openTag = openTag.replace(/>$/, ' xml:space="preserve">')
      }
      out += `${openTag}${escapeXml(newTexts[i])}</w:t>`
    }
    prev = run.end
  }
  out += paragraphXml.slice(prev)
  return out
}

function paragraphPattern(): RegExp {
  return /<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi
}

function replaceDocxPlaceholders(
  xml: string,
  fields: Array<{ key: string; value: string }> | undefined
): { xml: string; unfilled: string[] } {
  const fieldMap = new Map<string, string>()
  for (const field of fields || []) {
    const key = String(field?.key || '').trim().toLowerCase()
    if (key) fieldMap.set(key, String(field?.value ?? ''))
  }

  const consumedKeys = new Set<string>()
  const unfilled = new Set<string>()
  let out = xml.replace(paragraphPattern(), (paragraphXml) =>
    transformParagraphRuns(paragraphXml, EXPLICIT_FIELD_PATTERN, (match) => {
      const key = String(match[1] ?? match[2] ?? '').trim()
      const lower = key.toLowerCase()
      const value = fieldMap.get(lower)
      if (value !== undefined) {
        consumedKeys.add(lower)
        return value
      }
      if (key) unfilled.add(key)
      return null
    })
  )

  const remainingValues = (fields || [])
    .filter((field) => {
      const key = String(field?.key || '').trim().toLowerCase()
      return key && !consumedKeys.has(key) && String(field?.value ?? '').trim()
    })
    .map((field) => String(field.value))

  let blankCursor = 0
  out = out.replace(paragraphPattern(), (paragraphXml) =>
    transformParagraphRuns(paragraphXml, /_{4,}/g, (match) => {
      if (blankCursor < remainingValues.length) return remainingValues[blankCursor++]
      unfilled.add(match[0])
      return null
    })
  )

  return { xml: out, unfilled: Array.from(unfilled) }
}

function readDocxMarginAttrs(docXml: string): (name: string, fallbackPt: number) => number {
  const matches = Array.from(docXml.matchAll(/<w:pgMar\b([^>]*)\/?>/gi))
  const marAttrs = matches.length > 0 ? matches[matches.length - 1][1] : ''
  return (name: string, fallbackPt: number) => {
    const attr = new RegExp(`w:${name}=["'](\\d+)["']`, 'i').exec(marAttrs)
    return attr ? Math.round(Number(attr[1]) / 20) : fallbackPt
  }
}

export async function analyzeLetterheadFile(
  fileName: string,
  buffer: Buffer
): Promise<LetterheadAnalysis> {
  assertLetterheadFileSize(buffer)
  const ext = (fileName.split('.').pop() || '').toLowerCase()
  if (ext === 'pdf') {
    const pdf = await PDFDocument.load(buffer)
    const form = pdf.getForm()
    const fieldNames = form.getFields().map((f) => f.getName())
    const firstPage = pdf.getPageCount() > 0 ? pdf.getPage(0) : null
    const pageSize = firstPage ? firstPage.getSize() : { width: 595.28, height: 841.89 }
    return {
      format: 'pdf',
      pageCount: pdf.getPageCount(),
      detectedPlaceholders: fieldNames,
      safeZone: computePdfSafeZone(pageSize.width, pageSize.height)
    }
  }

  const files = boundedUnzipSync(buffer)
  const docXml = files['word/document.xml'] ? strFromU8(files['word/document.xml']) : ''
  const found = new Set<string>()
  let blankSeq = 1
  for (const m of extractDocxPlainText(docXml).matchAll(FIELD_PATTERN)) {
    found.add((m[1] || m[2] || `lacuna_${blankSeq++}`).trim())
  }

  const readAttr = readDocxMarginAttrs(docXml)
  const explicitPageBreaks = (docXml.match(/<w:br\b[^>]*w:type=["']page["'][^>]*\/?>/gi) || []).length
  const renderedPageBreaks = (docXml.match(/<w:lastRenderedPageBreak\b[^>]*\/?>/gi) || []).length

  return {
    format: 'docx',
    pageCount: Math.max(1, 1 + explicitPageBreaks + renderedPageBreaks),
    detectedPlaceholders: Array.from(found),
    safeZone: {
      topMarginPt: readAttr('top', 90),
      bottomMarginPt: readAttr('bottom', 72),
      leftMarginPt: readAttr('left', 72),
      rightMarginPt: readAttr('right', 72)
    }
  }
}

/**
 * Fills a DOCX letterhead WITHOUT recreating it: preserves headers, footers,
 * watermarks, media, styles and sectPr byte-for-byte, only replacing placeholders
 * and inserting structured paragraphs before </w:body> (or <w:sectPr>).
 */
export function fillDocxLetterhead(opts: {
  templateBuffer: Buffer
  documentTitle?: string
  fields?: Array<{ key: string; value: string }>
  paragraphs: string[]
  signatureBlock?: string
  locale?: DocsLocale
}): { buffer: Buffer; warnings: string[] } {
  const locale = normalizeLocale(opts.locale)
  assertLetterheadFileSize(opts.templateBuffer, locale)
  const files = boundedUnzipSync(opts.templateBuffer)
  const docEntry = files['word/document.xml']
  if (!docEntry) {
    throw new Error('Invalid DOCX file: word/document.xml was not found.')
  }

  const replaced = replaceDocxPlaceholders(strFromU8(docEntry), opts.fields)
  let xml = replaced.xml
  const warnings: string[] = replaced.unfilled.map((name) =>
    translateCore(locale, 'Placeholder não preenchido: {name}', { name })
  )

  const makeParaXml = (text: string, bold = false) =>
    `<w:p><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr><w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`

  const inserted: string[] = []
  if (opts.documentTitle) inserted.push(makeParaXml(opts.documentTitle, true))
  for (const p of opts.paragraphs) {
    if (p.trim()) inserted.push(makeParaXml(p.trim()))
  }
  if (opts.signatureBlock) inserted.push(makeParaXml(opts.signatureBlock, true))

  const sectIdx = xml.lastIndexOf('<w:sectPr')
  if (sectIdx !== -1) {
    xml = xml.slice(0, sectIdx) + inserted.join('') + xml.slice(sectIdx)
  } else {
    xml = xml.replace('</w:body>', `${inserted.join('')}</w:body>`)
  }

  files['word/document.xml'] = strToU8(xml)
  const outBytes = zipSync(files, { level: 6 })
  return { buffer: Buffer.from(outBytes), warnings }
}

/**
 * Fills a PDF letterhead WITHOUT recreating it: fills and flattens existing
 * AcroForm fields, embeds the original PDF page as a vector background layer
 * on every page and composes text strictly inside the safe writing zone,
 * repeating the letterhead on page breaks.
 */
export async function fillPdfLetterhead(opts: {
  templateBuffer: Buffer
  documentTitle?: string
  fields?: Array<{ key: string; value: string }>
  paragraphs: string[]
  signatureBlock?: string
  safeZone?: { topMarginPt: number; bottomMarginPt: number; leftMarginPt: number; rightMarginPt: number }
  locale?: DocsLocale
}): Promise<{ buffer: Buffer; previewSvgs: string[]; qaReport: VisualQAReport; warnings: string[] }> {
  const locale = normalizeLocale(opts.locale)
  const tr = (text: string, vars?: Record<string, string | number>) => translateCore(locale, text, vars)
  assertLetterheadFileSize(opts.templateBuffer, locale)
  const srcPdf = await PDFDocument.load(opts.templateBuffer)
  const srcPages = srcPdf.getPages()
  const basePage = srcPages[0]
  const { width, height } = basePage.getSize()
  const zone = opts.safeZone || computePdfSafeZone(width, height)

  const warnings: string[] = []

  // Fill AcroForm fields on the source document, update appearances and
  // flatten them into the page content stream BEFORE embedding the page, so
  // the filled values are actually present in the generated PDF.
  try {
    const form = srcPdf.getForm()
    const formFields = form.getFields()
    if (formFields.length > 0) {
      const fieldMap = new Map(
        (opts.fields || [])
          .filter((f) => f && String(f.key || '').trim())
          .map((f) => [String(f.key).trim().toLowerCase(), String(f.value ?? '')])
      )
      let updated = false
      for (const field of formFields) {
        const val = fieldMap.get(field.getName().trim().toLowerCase())
        if (val === undefined) continue
        const safeVal = toWinAnsiSafe(val)
        const anyField = field as any
        if (typeof anyField.setText === 'function') {
          anyField.setText(safeVal)
          updated = true
        } else if (typeof anyField.select === 'function') {
          try {
            anyField.select(safeVal)
            updated = true
          } catch {
            // Ignore values not present in dropdown/radio options.
          }
        } else if (typeof anyField.check === 'function' && /^(true|yes|sim|x|1|on|checked|marcado)$/i.test(val.trim())) {
          anyField.check()
          updated = true
        }
      }
      if (updated) form.updateFieldAppearances()
      form.flatten({ updateFieldAppearances: false })
    }
  } catch {
    // Forms with unsupported field types or damaged widgets should not block
    // letterhead preservation; continue with the rest of the document.
  }

  const outPdf = await PDFDocument.create()
  const fontRegular = await outPdf.embedFont(StandardFonts.Helvetica)
  const fontBold = await outPdf.embedFont(StandardFonts.HelveticaBold)
  const [embeddedBg] = await outPdf.embedPages([basePage])

  const usableWidth = Math.max(180, width - zone.leftMarginPt - zone.rightMarginPt)

  const allBlocks: Array<{ text: string; bold: boolean }> = []
  if (opts.documentTitle) allBlocks.push({ text: opts.documentTitle, bold: true })
  if (opts.fields && opts.fields.length > 0) {
    for (const f of opts.fields) {
      if (f.value) allBlocks.push({ text: `${f.key}: ${f.value}`, bold: false })
    }
  }
  for (const p of opts.paragraphs) {
    if (p.trim()) allBlocks.push({ text: p.trim(), bold: false })
  }
  if (opts.signatureBlock) allBlocks.push({ text: opts.signatureBlock, bold: true })

  let page = outPdf.addPage([width, height])
  page.drawPage(embeddedBg, { x: 0, y: 0, width, height })
  let cursorY = height - zone.topMarginPt
  const svgPages: string[][] = [[]]
  const qaMetrics: VisualPageMetric[] = []
  let usedY = 0

  const newPage = () => {
    qaMetrics.push({
      index: svgPages.length - 1,
      label: tr('Timbrado Pág. {number}', { number: svgPages.length }),
      fillRatio: Math.min(1, usedY / Math.max(1, height - zone.topMarginPt - zone.bottomMarginPt)),
      overflowChars: 0,
      collidesWithHeaderOrFooter: false
    })
    page = outPdf.addPage([width, height])
    page.drawPage(embeddedBg, { x: 0, y: 0, width, height })
    cursorY = height - zone.topMarginPt
    usedY = 0
    svgPages.push([])
  }

  for (const blk of allBlocks) {
    const fontSize = blk.bold ? 12 : 11
    const lineHeight = fontSize * 1.45
    const font = blk.bold ? fontBold : fontRegular
    const words = toWinAnsiSafe(blk.text).split(/\s+/).filter(Boolean)
    const lines: string[] = []
    let curr = words[0] || ''
    for (let i = 1; i < words.length; i++) {
      const cand = `${curr} ${words[i]}`
      if (font.widthOfTextAtSize(cand, fontSize) <= usableWidth) curr = cand
      else {
        lines.push(curr)
        curr = words[i]
      }
    }
    if (curr) lines.push(curr)

    for (const line of lines) {
      if (cursorY - lineHeight < zone.bottomMarginPt) newPage()
      page.drawText(line, {
        x: zone.leftMarginPt,
        y: cursorY,
        size: fontSize,
        font,
        color: rgb(0.08, 0.1, 0.14)
      })
      const svgY = height - cursorY + fontSize
      svgPages[svgPages.length - 1].push(
        `<text x="${zone.leftMarginPt}" y="${svgY.toFixed(1)}" font-family="Inter, sans-serif" font-size="${fontSize}" font-weight="${blk.bold ? '700' : '400'}" fill="#0F172A">${escapeXml(line)}</text>`
      )
      cursorY -= lineHeight
      usedY += lineHeight
    }
    cursorY -= 6
    usedY += 6
  }

  qaMetrics.push({
    index: svgPages.length - 1,
    label: tr('Timbrado Pág. {number}', { number: svgPages.length }),
    fillRatio: Math.min(1, usedY / Math.max(1, height - zone.topMarginPt - zone.bottomMarginPt)),
    overflowChars: 0,
    collidesWithHeaderOrFooter: false
  })

  const { report } = runVisualQA({
    tokens: {
      primary: '#1E293B',
      secondary: '#475569',
      accent: '#7C3AED',
      surface: '#FFFFFF',
      surfaceAlt: '#F8FAFC',
      textPrimary: '#0F172A',
      textMuted: '#64748B',
      border: '#CBD5E1',
      headingFont: 'Inter',
      bodyFont: 'Inter',
      monoFont: 'JetBrains Mono'
    },
    pages: qaMetrics,
    locale
  })

  const previewSvgs = svgPages.map(
    (els, idx) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="background:#fff"><rect x="0" y="0" width="${width}" height="${height}" fill="#FFFFFF" stroke="#CBD5E1"/><rect x="${zone.leftMarginPt}" y="${zone.topMarginPt}" width="${usableWidth}" height="${height - zone.topMarginPt - zone.bottomMarginPt}" fill="none" stroke="#94A3B8" stroke-dasharray="4 4" opacity="0.45"/><text x="${zone.leftMarginPt}" y="28" font-size="10" fill="#64748B">${escapeXml(tr('[Cabeçalho Original do Timbrado Preservado, Pág. {number}]', { number: idx + 1 }))}</text>${els.join('')}<text x="${zone.leftMarginPt}" y="${height - 22}" font-size="10" fill="#64748B">${escapeXml(tr('[Rodapé Original do Timbrado Preservado]'))}</text></svg>`
  )

  return {
    buffer: Buffer.from(await outPdf.save()),
    previewSvgs,
    qaReport: report,
    warnings
  }
}
