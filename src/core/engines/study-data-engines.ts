import type { DesignTokens, VisualQAReport } from '../types.ts'
import { runVisualQA } from '../qa/visual-qa.ts'
import { normalizeLocale, type DocsLocale } from '../i18n.ts'
import { translateCore } from '../translate.ts'
import { sanitizeDesignTokens } from '../util/token-safety.ts'

import { escapeXml } from './xlsx-engine.ts'

export {
  escapeXml,
  renderXlsxWorkbook,
  renderXlsxWorkbookWithReport,
  toArgb,
  type XlsxBorderSideInput,
  type XlsxBorderSideStyle,
  type XlsxCellBorder,
  type XlsxCellInput,
  type XlsxCellStyle,
  type XlsxColumnSpec,
  type XlsxConditionalFormat,
  type XlsxDxfStyle,
  type XlsxKpiCard,
  type XlsxRenderResult,
  type XlsxRichCell,
  type XlsxSheetInput,
  type XlsxSummaryRow,
  type XlsxThemeOverrides,
  type XlsxWorkbookInput
} from './xlsx-engine.ts'

function wrapMindMapText(text: string, maxChars: number, maxLines: number): string[] {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return []
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    const next = current ? `${current} ${word}` : word
    if (next.length <= maxChars) {
      current = next
    } else {
      if (current) lines.push(current)
      current = word
      if (lines.length >= maxLines) break
    }
  }
  if (current && lines.length < maxLines) lines.push(current)
  return lines.slice(0, maxLines)
}

export function renderMindMapOrTimelineSvg(opts: {
  rootLabel: string
  mode: 'mindmap' | 'timeline'
  nodes: Array<{ id: string; label: string; detail?: string; dateOrOrder?: string; children?: Array<{ label: string }> }>
  tokens: DesignTokens
  locale?: string
}): { svg: string; qaReport: VisualQAReport } {
  const locale = normalizeLocale(opts.locale)
  const tr = (text: string, vars?: Record<string, string | number>) => translateCore(locale, text, vars)
  const tokens = sanitizeDesignTokens(opts.tokens)
  const nodes = opts.nodes.slice(0, 12)
  const elements: string[] = []

  if (opts.mode === 'timeline') {
    const w = 1200
    const h = 680
    elements.push(`<line x1="80" y1="340" x2="${w - 80}" y2="340" stroke="${escapeXml(tokens.primary)}" stroke-width="4"/>`)
    const step = nodes.length > 1 ? (w - 220) / (nodes.length - 1) : 0
    nodes.forEach((n, idx) => {
      const x = 110 + idx * step
      const above = idx % 2 === 0
      const boxY = above ? 140 : 400
      const lines = wrapMindMapText(n.label, 20, 2)
      elements.push(`<line x1="${x}" y1="340" x2="${x}" y2="${above ? 245 : 400}" stroke="${escapeXml(tokens.border)}" stroke-width="2"/>`)
      elements.push(`<circle cx="${x}" cy="340" r="10" fill="${escapeXml(tokens.accent)}"/>`)
      elements.push(`<rect x="${x - 86}" y="${boxY}" width="172" height="100" rx="12" fill="${escapeXml(tokens.surfaceAlt)}" stroke="${escapeXml(tokens.border)}"/>`)
      elements.push(`<text x="${x}" y="${boxY + 26}" text-anchor="middle" font-size="11" font-weight="700" fill="${escapeXml(tokens.accent)}">${escapeXml(String(n.dateOrOrder || `#${idx + 1}`))}</text>`)
      lines.forEach((l, li) => {
        elements.push(`<text x="${x}" y="${boxY + 52 + li * 17}" text-anchor="middle" font-size="12" font-weight="600" fill="${escapeXml(tokens.textPrimary)}">${escapeXml(l)}</text>`)
      })
    })
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" font-family="Segoe UI, Inter, Arial, sans-serif"><rect width="${w}" height="${h}" fill="${escapeXml(tokens.surface)}"/><text x="48" y="48" font-size="22" font-weight="700" fill="${escapeXml(tokens.primary)}">${escapeXml(opts.rootLabel)}</text>${elements.join('')}</svg>`
    const { report } = runVisualQA({
      tokens,
      pages: [{ index: 0, label: tr('Diagrama {number}', { number: 1 }), fillRatio: 0.7, overflowChars: 0 }],
      locale
    })
    return { svg, qaReport: report }
  }

  const w = 1440
  const rightCount = Math.ceil(nodes.length / 2)
  const leftCount = nodes.length - rightCount
  const maxSide = Math.max(rightCount, leftCount, 1)
  const h = Math.max(820, 180 + maxSide * 145)
  const cx = w / 2
  const cy = h / 2

  const branchPalette = [
    tokens.accent || '#0D9488',
    '#2563EB',
    '#7C3AED',
    '#D97706',
    '#059669'
  ]

  const renderSide = (sideNodes: typeof nodes, side: 'left' | 'right', colorOffset: number) => {
    const count = sideNodes.length
    if (count === 0) return
    const topPad = 96
    const bottomPad = 60
    const usableH = h - topPad - bottomPad
    const stepY = count === 1 ? 0 : usableH / (count - 1)

    sideNodes.forEach((n, i) => {
      const branchColor = branchPalette[(i + colorOffset) % branchPalette.length]
      const ny = count === 1 ? cy : topPad + i * stepY
      const cardW = 248
      const labelLines = wrapMindMapText(n.label, 24, 2)
      const children = Array.isArray(n.children) ? n.children.slice(0, 3).map((c) => c.label).filter(Boolean) : []
      const subText = children.length === 0 && n.detail ? wrapMindMapText(n.detail, 28, 2) : []
      const cardH = Math.max(54, 24 + labelLines.length * 19 + subText.length * 15)

      const hubEdgeX = side === 'right' ? cx + 118 : cx - 118
      const cardX = side === 'right' ? cx + 235 : cx - 235 - cardW
      const cardEdgeX = side === 'right' ? cardX : cardX + cardW
      const ctrl1X = hubEdgeX + (side === 'right' ? 68 : -68)
      const ctrl2X = cardEdgeX + (side === 'right' ? -68 : 68)

      // Smooth organic cubic Bezier curve from central hub to node
      elements.push(
        `<path d="M ${hubEdgeX} ${cy} C ${ctrl1X} ${cy}, ${ctrl2X} ${ny}, ${cardEdgeX} ${ny}" fill="none" stroke="${escapeXml(branchColor)}" stroke-width="3" opacity="0.72"/>`
      )
      elements.push(`<circle cx="${cardEdgeX}" cy="${ny}" r="4.5" fill="${escapeXml(branchColor)}"/>`)

      // Node card
      const cardTop = ny - cardH / 2
      elements.push(
        `<rect x="${cardX}" y="${cardTop}" width="${cardW}" height="${cardH}" rx="14" fill="${escapeXml(tokens.surfaceAlt)}" stroke="${escapeXml(branchColor)}" stroke-width="1.8"/>`
      )
      const accentBarX = side === 'right' ? cardX : cardX + cardW - 6
      elements.push(
        `<rect x="${accentBarX}" y="${cardTop + 6}" width="6" height="${cardH - 12}" rx="3" fill="${escapeXml(branchColor)}"/>`
      )
      const textStartY = cardTop + 23 + (subText.length === 0 && labelLines.length === 1 ? 10 : 0)
      labelLines.forEach((line, li) => {
        elements.push(
          `<text x="${cardX + 18}" y="${textStartY + li * 19}" font-size="14" font-weight="700" fill="${escapeXml(tokens.textPrimary)}">${escapeXml(line)}</text>`
        )
      })
      subText.forEach((line, si) => {
        elements.push(
          `<text x="${cardX + 18}" y="${textStartY + labelLines.length * 19 + 4 + si * 15}" font-size="11" fill="${escapeXml(tokens.textMuted)}">${escapeXml(line)}</text>`
        )
      })

      // Child sub-branches fanning out cleanly
      if (children.length > 0) {
        const childW = 166
        const childStartY = ny - ((children.length - 1) * 34) / 2
        const parentOuterX = side === 'right' ? cardX + cardW : cardX
        const childX = side === 'right' ? parentOuterX + 34 : parentOuterX - 34 - childW
        const childEdgeX = side === 'right' ? childX : childX + childW
        children.forEach((cLabel, ci) => {
          const cyChild = childStartY + ci * 34
          const midX = (parentOuterX + childEdgeX) / 2
          elements.push(
            `<path d="M ${parentOuterX} ${ny} C ${midX} ${ny}, ${midX} ${cyChild}, ${childEdgeX} ${cyChild}" fill="none" stroke="${escapeXml(branchColor)}" stroke-width="1.6" opacity="0.5"/>`
          )
          elements.push(
            `<rect x="${childX}" y="${cyChild - 13}" width="${childW}" height="26" rx="13" fill="${escapeXml(tokens.surface)}" stroke="${escapeXml(branchColor)}" stroke-width="1.1" opacity="0.92"/>`
          )
          const cText = wrapMindMapText(cLabel, 21, 1)[0] || cLabel
          elements.push(
            `<text x="${childX + childW / 2}" y="${cyChild + 4}" text-anchor="middle" font-size="11" font-weight="500" fill="${escapeXml(tokens.textPrimary)}">${escapeXml(cText)}</text>`
          )
        })
      }
    })
  }

  renderSide(nodes.slice(0, rightCount), 'right', 0)
  renderSide(nodes.slice(rightCount), 'left', rightCount)

  // Central Hub
  const rootLines = wrapMindMapText(opts.rootLabel || tr('Mapa Mental'), 20, 3)
  const hubW = 236
  const hubH = Math.max(82, 34 + rootLines.length * 22)
  elements.push(`<rect x="${cx - hubW / 2 - 5}" y="${cy - hubH / 2 - 5}" width="${hubW + 10}" height="${hubH + 10}" rx="28" fill="${escapeXml(tokens.accent)}" opacity="0.14"/>`)
  elements.push(`<rect x="${cx - hubW / 2}" y="${cy - hubH / 2}" width="${hubW}" height="${hubH}" rx="24" fill="${escapeXml(tokens.primary)}"/>`)
  const rootStartY = cy - ((rootLines.length - 1) * 22) / 2 + 5
  rootLines.forEach((line, li) => {
    elements.push(
      `<text x="${cx}" y="${rootStartY + li * 22}" text-anchor="middle" font-size="16" font-weight="800" fill="${escapeXml(tokens.surface)}">${escapeXml(line)}</text>`
    )
  })

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" font-family="Segoe UI, Inter, Arial, sans-serif">` +
    `<defs><pattern id="mm-dots" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="12" cy="12" r="1.1" fill="${escapeXml(tokens.border)}" opacity="0.45"/></pattern></defs>` +
    `<rect width="${w}" height="${h}" fill="${escapeXml(tokens.surface)}"/>` +
    `<rect width="${w}" height="${h}" fill="url(#mm-dots)"/>` +
    `${elements.join('')}` +
    `</svg>`

  const { report } = runVisualQA({
    tokens,
    pages: [{ index: 0, label: tr('Diagrama {number}', { number: 1 }), fillRatio: 0.75, overflowChars: 0 }],
    locale
  })
  return { svg, qaReport: report }
}

function neutralizeSpreadsheetFormula(value: unknown): string {
  const raw = String(value ?? '')
  // OWASP CSV/TSV injection guidance: cells starting with these characters can be
  // interpreted as formulas or DDE payloads by Excel/LibreOffice/Google Sheets.
  return /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
}

export function exportFlashcardsCsvAndAnki(opts: {
  deckTitle: string
  cards: Array<{
    front: string
    back?: string
    options?: string[]
    correctIndex?: number
    explanation?: string
    citationLocator?: string
  }>
  locale?: string
}): { csvText: string; ankiTsvText: string } {
  const locale = normalizeLocale(opts.locale)
  const tr = (text: string) => translateCore(locale, text)
  const escCsv = (v: string) => `"${neutralizeSpreadsheetFormula(v).replace(/"/g, '""')}"`
  const escTsv = (v: string) =>
    neutralizeSpreadsheetFormula(String(v ?? '')).replace(/[\t\r\n]+/g, ' ')
  const resolveAnswer = (c: { back?: string; options?: string[]; correctIndex?: number }) => {
    if (c.back && String(c.back).trim()) return String(c.back)
    if (Array.isArray(c.options) && typeof c.correctIndex === 'number' && c.options[c.correctIndex]) {
      return String(c.options[c.correctIndex])
    }
    return ''
  }
  const csvRows = [
    [tr('Pergunta'), tr('Resposta'), tr('Explicação'), tr('Fonte')].map(escCsv).join(','),
    ...opts.cards.map((c) =>
      [c.front, resolveAnswer(c), c.explanation || '', c.citationLocator || ''].map(escCsv).join(',')
    )
  ]
  const ankiRows = opts.cards.map((c) => {
    const answer = resolveAnswer(c)
    const citationCell = c.citationLocator ? ` (${escTsv(c.citationLocator)})` : ''
    return `${escTsv(c.front)}\t${escTsv(answer)}${citationCell}`
  })
  return {
    csvText: csvRows.join('\n'),
    ankiTsvText: ankiRows.join('\n')
  }
}
