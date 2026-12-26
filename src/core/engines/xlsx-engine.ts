import { strToU8, zipSync } from 'fflate'
import type { DesignTokens, VisualQAIssue, VisualQAReport } from '../types.ts'
import { contrastRatio } from '../qa/visual-qa.ts'
import { normalizeLocale, type DocsLocale } from '../i18n.ts'
import { translateCore } from '../translate.ts'
import { normalizeSafeColor, safeFontName, sanitizeDesignTokens } from '../util/token-safety.ts'

export type XlsxBorderSideStyle = 'none' | 'thin' | 'medium' | 'thick' | 'double' | 'dashed' | 'dotted'

export interface XlsxBorderSideInput {
  style?: XlsxBorderSideStyle
  color?: string
}

export interface XlsxCellBorder {
  top?: XlsxBorderSideStyle | XlsxBorderSideInput
  bottom?: XlsxBorderSideStyle | XlsxBorderSideInput
  left?: XlsxBorderSideStyle | XlsxBorderSideInput
  right?: XlsxBorderSideStyle | XlsxBorderSideInput
  style?: XlsxBorderSideStyle
  color?: string
}

export interface XlsxCellStyle {
  fontName?: string
  fontSize?: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  fontColor?: string
  bgColor?: string
  align?: 'left' | 'center' | 'right'
  verticalAlign?: 'top' | 'center' | 'bottom'
  wrapText?: boolean
  indent?: number
  numFmt?: string
  border?: XlsxCellBorder
}

export interface XlsxRichCell {
  value?: string | number | boolean | null
  formula?: string
  numFmt?: string
  style?: XlsxCellStyle
}

export type XlsxCellInput = string | number | boolean | null | undefined | XlsxRichCell

export interface XlsxColumnSpec {
  header?: string
  width?: number
  align?: 'left' | 'center' | 'right'
  numFmt?: string
  headerBg?: string
  headerColor?: string
  fontColor?: string
  bgColor?: string
  fontSize?: number
  bold?: boolean
  signColors?: boolean
}

export interface XlsxDxfStyle {
  fontColor?: string
  bgColor?: string
  bold?: boolean
  italic?: boolean
}

export interface XlsxConditionalFormat {
  range?: string
  column?: number
  type: 'signColors' | 'cellIs' | 'colorScale' | 'dataBar' | 'containsText'
  operator?: 'greaterThan' | 'lessThan' | 'greaterThanOrEqual' | 'lessThanOrEqual' | 'equal' | 'notEqual' | 'between'
  value?: number | string
  value2?: number | string
  text?: string
  minColor?: string
  midColor?: string
  maxColor?: string
  color?: string
  style?: XlsxDxfStyle
  positiveStyle?: XlsxDxfStyle
  negativeStyle?: XlsxDxfStyle
  zeroStyle?: XlsxDxfStyle
}

export interface XlsxKpiCard {
  label: string
  value?: string | number | null
  formula?: string
  numFmt?: string
  accentColor?: string
  fontColor?: string
  bgColor?: string
}

export interface XlsxSummaryRow {
  label?: string
  labelCol?: number
  values?: XlsxCellInput[]
  cells?: Record<string, XlsxCellInput>
  aggregates?: Record<string, 'SUM' | 'AVERAGE' | 'COUNT' | 'MIN' | 'MAX'>
  style?: XlsxCellStyle
}

export interface XlsxSheetInput {
  name: string
  title?: string
  subtitle?: string
  headers: string[]
  columns?: XlsxColumnSpec[]
  rows: XlsxCellInput[][]
  kpiCards?: XlsxKpiCard[]
  summaryRows?: XlsxSummaryRow[]
  summaryFormulaRow?: boolean
  conditionalFormats?: XlsxConditionalFormat[]
  merges?: string[]
  rowHeights?: Record<string, number>
  rowStyles?: Record<string, XlsxCellStyle>
  autoFilter?: boolean
  freezeHeader?: boolean
  showTitleBanner?: boolean
  tabColor?: string
  showGridLines?: boolean
  orientation?: 'landscape' | 'portrait'
}

export interface XlsxThemeOverrides {
  primary?: string
  secondary?: string
  accent?: string
  surface?: string
  surfaceAlt?: string
  textPrimary?: string
  textMuted?: string
  border?: string
  fontFamily?: string
  headingFont?: string
  bodyFont?: string
  monoFont?: string
  titleFontSize?: number
  headerFontSize?: number
  bodyFontSize?: number
  zebraStriping?: boolean
}

export interface XlsxWorkbookInput {
  workbookTitle?: string
  subtitle?: string
  showTitleBanner?: boolean
  sheets: XlsxSheetInput[]
  tokens?: DesignTokens
  themeOverrides?: XlsxThemeOverrides
  locale?: string
}

export interface XlsxRenderResult {
  buffer: Buffer
  previewSvgs: string[]
  qaReport: VisualQAReport
}

const VALID_BORDER_STYLES = new Set<XlsxBorderSideStyle>([
  'none',
  'thin',
  'medium',
  'thick',
  'double',
  'dashed',
  'dotted'
])

const VALID_CF_OPERATORS = new Set([
  'greaterThan',
  'lessThan',
  'greaterThanOrEqual',
  'lessThanOrEqual',
  'equal',
  'notEqual',
  'between'
])

const VALID_AGGREGATES = new Set(['SUM', 'AVERAGE', 'COUNT', 'MIN', 'MAX'])

const NAMED_NUM_FMTS: Record<string, { id?: number; code: string }> = {
  general: { id: 0, code: 'General' },
  integer: { code: '#,##0' },
  decimal: { code: '#,##0.00' },
  number: { code: '#,##0.00' },
  currency: { code: '"R$" #,##0.00;[Red]-"R$" #,##0.00' },
  currency_brl: { code: '"R$" #,##0.00;[Red]-"R$" #,##0.00' },
  brl: { code: '"R$" #,##0.00;[Red]-"R$" #,##0.00' },
  currency_usd: { code: '"$"#,##0.00;[Red]-"$"#,##0.00' },
  usd: { code: '"$"#,##0.00;[Red]-"$"#,##0.00' },
  currency_eur: { code: '#,##0.00" €";[Red]-#,##0.00" €"' },
  eur: { code: '#,##0.00" €";[Red]-#,##0.00" €"' },
  percent: { code: '0.0%' },
  percent_int: { code: '0%' },
  date: { code: 'dd/mm/yyyy' },
  datetime: { code: 'dd/mm/yyyy hh:mm' }
}

const DANGEROUS_FORMULA_RE =
  /(?:\||\b(?:DDE|DDEAUTO|CMD|SHELL|EXEC|SYSTEM|WEBSERVICE|RTD|CALL|REGISTER|SQL\.REQUEST|HYPERLINK)\s*\(|file:\/\/|https?:\/\/|'\s*\[)/i

const NON_ADDITIVE_HEADER_RE =
  /\b(id|c[oó]d(?:igo)?|code|sku|cpf|cnpj|cep|tel(?:efone)?|phone|ano|year|m[eê]s|month|dia|day|idade|age|zip|n[uú]mero|number|%|taxa|rate|ratio|percent(?:ual)?|margem|margin|pre[cç]o\s*unit|unit\s*price|indice|[ií]ndice|index)\b/i

const CELL_REF_RE = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/
const RANGE_REF_RE = /^[A-Z]{1,3}[1-9][0-9]{0,6}(?::[A-Z]{1,3}[1-9][0-9]{0,6})?$/
const XML_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g

function stripXmlControls(val: string): string {
  return val.replace(XML_CONTROL_RE, '')
}

export function escapeXml(val: string): string {
  return stripXmlControls(String(val ?? ''))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function xmlTextElement(text: string): string {
  const clean = stripXmlControls(text)
  const needsPreserve = /^\s|\s$|\n|\r|\t|  /.test(clean)
  return needsPreserve ? `<t xml:space="preserve">${escapeXml(clean)}</t>` : `<t>${escapeXml(clean)}</t>`
}

function colLetter(idx: number): string {
  let s = ''
  let n = idx + 1
  while (n > 0) {
    const rem = (n - 1) % 26
    s = String.fromCharCode(65 + rem) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

function colIndexFromLetters(letters: string): number {
  let idx = 0
  const upper = letters.toUpperCase()
  for (let i = 0; i < upper.length; i++) {
    idx = idx * 26 + (upper.charCodeAt(i) - 64)
  }
  return idx - 1
}

function expandToHex6(color: string | undefined, fallback: string): string {
  const normalized = normalizeSafeColor(color)
  if (!normalized) {
    const fb = String(fallback || '000000').replace('#', '').trim().toUpperCase()
    return /^[0-9A-F]{6}$/.test(fb) ? fb : '000000'
  }
  const clean = normalized.replace('#', '').toUpperCase()
  if (clean.length === 3) {
    return clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
  }
  if (clean.length === 4) {
    return clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
  }
  if (clean.length === 8) {
    return clean.slice(0, 6)
  }
  return /^[0-9A-F]{6}$/.test(clean) ? clean : fallback.replace('#', '').toUpperCase()
}

export function toArgb(hex: string | undefined, fallback: string): string {
  const normalized = normalizeSafeColor(hex)
  if (!normalized) {
    const fb = String(fallback || '000000').replace('#', '').trim().toUpperCase()
    return /^[0-9A-F]{6}$/.test(fb) ? `FF${fb}` : 'FF000000'
  }
  const clean = normalized.replace('#', '').toUpperCase()
  if (clean.length === 3) {
    return `FF${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
  }
  if (clean.length === 4) {
    // CSS #RGBA -> OOXML AARRGGBB
    const r = clean[0] + clean[0]
    const g = clean[1] + clean[1]
    const b = clean[2] + clean[2]
    const a = clean[3] + clean[3]
    return `${a}${r}${g}${b}`
  }
  if (clean.length === 6) {
    return `FF${clean}`
  }
  if (clean.length === 8) {
    // CSS #RRGGBBAA -> OOXML AARRGGBB
    return `${clean.slice(6, 8)}${clean.slice(0, 6)}`
  }
  const fb = String(fallback || '000000').replace('#', '').trim().toUpperCase()
  return /^[0-9A-F]{6}$/.test(fb) ? `FF${fb}` : 'FF000000'
}

function hexLuminance(hex6: string): number {
  const clean = hex6.replace('#', '').slice(0, 6)
  const num = parseInt(clean.padEnd(6, '0'), 16)
  const rgb = [(num >> 16) & 255, (num >> 8) & 255, num & 255]
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function pickContrastInk(bgHex6: string): string {
  return hexLuminance(bgHex6) > 0.45 ? '#0F172A' : '#FFFFFF'
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

function sanitizeSheetName(raw: string | undefined, fallbackIdx: number, usedLower: Set<string>): string {
  const cleaned = stripXmlControls(String(raw ?? ''))
    .replace(/[:\\/?*\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^'+|'+$/g, '')
    .trim()
  const base = (cleaned || `Sheet ${fallbackIdx + 1}`).slice(0, 31).trim() || `Sheet ${fallbackIdx + 1}`
  if (!usedLower.has(base.toLowerCase())) {
    usedLower.add(base.toLowerCase())
    return base
  }
  for (let n = 2; n <= 999; n++) {
    const suffix = ` (${n})`
    const candidate = `${base.slice(0, 31 - suffix.length).trim()}${suffix}`
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase())
      return candidate
    }
  }
  const fallback = `S${fallbackIdx + 1}`
  usedLower.add(fallback.toLowerCase())
  return fallback
}

function sanitizeSafeNumFmt(raw: string | undefined): { id?: number; code: string } | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const named = NAMED_NUM_FMTS[trimmed.toLowerCase()]
  if (named) return named
  const cleaned = stripXmlControls(trimmed)
  if (!cleaned || cleaned.length > 80 || /[<>]/.test(cleaned)) return null
  return { code: cleaned }
}

function validateSafeFormula(raw: string): { ok: true; formula: string } | { ok: false; reason: string } {
  const stripped = stripXmlControls(raw).trim().replace(/^=+/, '').trim()
  if (!stripped) return { ok: false, reason: 'empty_formula' }
  if (stripped.length > 4096) return { ok: false, reason: 'formula_too_long' }
  if (DANGEROUS_FORMULA_RE.test(stripped)) return { ok: false, reason: 'blocked_formula_token' }
  return { ok: true, formula: stripped }
}

function isRichCell(cell: XlsxCellInput): cell is XlsxRichCell {
  return Boolean(cell) && typeof cell === 'object' && !Array.isArray(cell)
}

interface ResolvedFont {
  name: string
  size: number
  bold: boolean
  italic: boolean
  underline: boolean
  colorArgb: string
}

interface ResolvedBorderSide {
  style: XlsxBorderSideStyle
  colorArgb?: string
}

interface ResolvedBorder {
  left?: ResolvedBorderSide
  right?: ResolvedBorderSide
  top?: ResolvedBorderSide
  bottom?: ResolvedBorderSide
}

interface ResolvedXf {
  numFmtId: number
  fontId: number
  fillId: number
  borderId: number
  align?: 'left' | 'center' | 'right'
  verticalAlign?: 'top' | 'center' | 'bottom'
  wrapText?: boolean
  indent?: number
}

interface ResolvedDxf {
  fontColorArgb?: string
  bgColorArgb?: string
  bold?: boolean
  italic?: boolean
}

class StylesRegistry {
  private numFmts: Array<{ id: number; code: string }> = []
  private numFmtMap = new Map<string, number>()
  private fonts: ResolvedFont[] = []
  private fontMap = new Map<string, number>()
  private fills: Array<{ kind: 'none' | 'gray125' | 'solid'; argb?: string }> = [
    { kind: 'none' },
    { kind: 'gray125' }
  ]
  private fillMap = new Map<string, number>()
  private borders: ResolvedBorder[] = [{}]
  private borderMap = new Map<string, number>()
  private xfs: ResolvedXf[] = []
  private xfMap = new Map<string, number>()
  private dxfs: ResolvedDxf[] = []
  private dxfMap = new Map<string, number>()

  constructor(baseFont: ResolvedFont) {
    // Font 0 is the workbook default (Normal) font
    this.registerFont(baseFont)
    // xf 0 is the workbook default (Normal) cell style
    this.xfs.push({ numFmtId: 0, fontId: 0, fillId: 0, borderId: 0 })
    this.xfMap.set(this.xfKey(this.xfs[0]), 0)
  }

  registerNumFmt(raw: string | undefined): number {
    const resolved = sanitizeSafeNumFmt(raw)
    if (!resolved) return 0
    if (typeof resolved.id === 'number') return resolved.id
    const existing = this.numFmtMap.get(resolved.code)
    if (existing !== undefined) return existing
    const id = 164 + this.numFmts.length
    this.numFmts.push({ id, code: resolved.code })
    this.numFmtMap.set(resolved.code, id)
    return id
  }

  registerFont(font: ResolvedFont): number {
    const key = `${font.name}|${font.size}|${font.bold ? 1 : 0}|${font.italic ? 1 : 0}|${font.underline ? 1 : 0}|${font.colorArgb}`
    const existing = this.fontMap.get(key)
    if (existing !== undefined) return existing
    const id = this.fonts.length
    this.fonts.push(font)
    this.fontMap.set(key, id)
    return id
  }

  registerFill(argb: string | undefined): number {
    if (!argb) return 0
    const normalized = argb.toUpperCase()
    const existing = this.fillMap.get(normalized)
    if (existing !== undefined) return existing
    const id = this.fills.length
    this.fills.push({ kind: 'solid', argb: normalized })
    this.fillMap.set(normalized, id)
    return id
  }

  registerBorder(border: ResolvedBorder): number {
    const sideKey = (s?: ResolvedBorderSide) => (s && s.style !== 'none' ? `${s.style}:${s.colorArgb || ''}` : '')
    const key = `${sideKey(border.left)}|${sideKey(border.right)}|${sideKey(border.top)}|${sideKey(border.bottom)}`
    if (key === '|||') return 0
    const existing = this.borderMap.get(key)
    if (existing !== undefined) return existing
    const id = this.borders.length
    this.borders.push(border)
    this.borderMap.set(key, id)
    return id
  }

  registerXf(xf: ResolvedXf): number {
    const key = this.xfKey(xf)
    const existing = this.xfMap.get(key)
    if (existing !== undefined) return existing
    const id = this.xfs.length
    this.xfs.push(xf)
    this.xfMap.set(key, id)
    return id
  }

  registerDxf(dxf: ResolvedDxf): number {
    const key = `${dxf.fontColorArgb || ''}|${dxf.bgColorArgb || ''}|${dxf.bold ? 1 : 0}|${dxf.italic ? 1 : 0}`
    const existing = this.dxfMap.get(key)
    if (existing !== undefined) return existing
    const id = this.dxfs.length
    this.dxfs.push(dxf)
    this.dxfMap.set(key, id)
    return id
  }

  private xfKey(xf: ResolvedXf): string {
    return `${xf.numFmtId}|${xf.fontId}|${xf.fillId}|${xf.borderId}|${xf.align || ''}|${xf.verticalAlign || ''}|${xf.wrapText ? 1 : 0}|${xf.indent || 0}`
  }

  buildXml(): string {
    const numFmtsXml =
      this.numFmts.length > 0
        ? `<numFmts count="${this.numFmts.length}">` +
          this.numFmts.map((nf) => `<numFmt numFmtId="${nf.id}" formatCode="${escapeXml(nf.code)}"/>`).join('') +
          `</numFmts>`
        : ''

    const fontsXml =
      `<fonts count="${this.fonts.length}">` +
      this.fonts
        .map(
          (f) =>
            `<font>` +
            (f.bold ? `<b/>` : '') +
            (f.italic ? `<i/>` : '') +
            (f.underline ? `<u/>` : '') +
            `<sz val="${f.size}"/>` +
            `<color rgb="${f.colorArgb}"/>` +
            `<name val="${escapeXml(f.name)}"/>` +
            `</font>`
        )
        .join('') +
      `</fonts>`

    const fillsXml =
      `<fills count="${this.fills.length}">` +
      this.fills
        .map((fill) => {
          if (fill.kind === 'none') return `<fill><patternFill patternType="none"/></fill>`
          if (fill.kind === 'gray125') return `<fill><patternFill patternType="gray125"/></fill>`
          return `<fill><patternFill patternType="solid"><fgColor rgb="${fill.argb}"/></patternFill></fill>`
        })
        .join('') +
      `</fills>`

    const renderSide = (tag: string, side?: ResolvedBorderSide) => {
      if (!side || side.style === 'none') return `<${tag}/>`
      return side.colorArgb
        ? `<${tag} style="${side.style}"><color rgb="${side.colorArgb}"/></${tag}>`
        : `<${tag} style="${side.style}"/>`
    }

    const bordersXml =
      `<borders count="${this.borders.length}">` +
      this.borders
        .map(
          (b) =>
            `<border>` +
            renderSide('left', b.left) +
            renderSide('right', b.right) +
            renderSide('top', b.top) +
            renderSide('bottom', b.bottom) +
            `<diagonal/>` +
            `</border>`
        )
        .join('') +
      `</borders>`

    const cellStyleXfsXml = `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`

    const cellXfsXml =
      `<cellXfs count="${this.xfs.length}">` +
      this.xfs
        .map((xf) => {
          const applyNum = xf.numFmtId > 0 ? ` applyNumberFormat="1"` : ''
          const applyFont = xf.fontId > 0 ? ` applyFont="1"` : ''
          const applyFill = xf.fillId > 0 ? ` applyFill="1"` : ''
          const applyBorder = xf.borderId > 0 ? ` applyBorder="1"` : ''
          const hasAlign = Boolean(xf.align || xf.verticalAlign || xf.wrapText || (xf.indent && xf.indent > 0))
          const applyAlign = hasAlign ? ` applyAlignment="1"` : ''
          const alignAttrs = [
            xf.align ? `horizontal="${xf.align}"` : '',
            xf.verticalAlign ? `vertical="${xf.verticalAlign}"` : '',
            xf.wrapText ? `wrapText="1"` : '',
            xf.indent && xf.indent > 0 ? `indent="${Math.min(15, Math.floor(xf.indent))}"` : ''
          ]
            .filter(Boolean)
            .join(' ')
          const alignXml = hasAlign ? `<alignment ${alignAttrs}/>` : ''
          return `<xf numFmtId="${xf.numFmtId}" fontId="${xf.fontId}" fillId="${xf.fillId}" borderId="${xf.borderId}" xfId="0"${applyNum}${applyFont}${applyFill}${applyBorder}${applyAlign}>${alignXml}</xf>`
        })
        .join('') +
      `</cellXfs>`

    const cellStylesXml = `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>`

    const dxfsXml =
      this.dxfs.length > 0
        ? `<dxfs count="${this.dxfs.length}">` +
          this.dxfs
            .map((d) => {
              const fontPart =
                d.fontColorArgb || d.bold || d.italic
                  ? `<font>${d.bold ? '<b/>' : ''}${d.italic ? '<i/>' : ''}${d.fontColorArgb ? `<color rgb="${d.fontColorArgb}"/>` : ''}</font>`
                  : ''
              const fillPart = d.bgColorArgb
                ? `<fill><patternFill patternType="solid"><bgColor rgb="${d.bgColorArgb}"/></patternFill></fill>`
                : ''
              return `<dxf>${fontPart}${fillPart}</dxf>`
            })
            .join('') +
          `</dxfs>`
        : ''

    // Strict ECMA-376 <styleSheet> element order
    return (
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      numFmtsXml +
      fontsXml +
      fillsXml +
      bordersXml +
      cellStyleXfsXml +
      cellXfsXml +
      cellStylesXml +
      dxfsXml +
      `</styleSheet>`
    )
  }
}

function resolveBorder(input: XlsxCellBorder | undefined, defaultColorArgb: string): ResolvedBorder {
  if (!input) return {}
  const defaultStyle: XlsxBorderSideStyle =
    input.style && VALID_BORDER_STYLES.has(input.style) ? input.style : 'thin'
  const fallbackHex6 = defaultColorArgb.length === 8 ? defaultColorArgb.slice(2) : defaultColorArgb
  const sharedColorArgb = input.color ? toArgb(input.color, fallbackHex6) : defaultColorArgb

  const resolveSide = (side: XlsxBorderSideStyle | XlsxBorderSideInput | undefined): ResolvedBorderSide | undefined => {
    if (!side) return undefined
    if (typeof side === 'string') {
      const style = VALID_BORDER_STYLES.has(side) ? side : defaultStyle
      return style === 'none' ? undefined : { style, colorArgb: sharedColorArgb }
    }
    const style = side.style && VALID_BORDER_STYLES.has(side.style) ? side.style : defaultStyle
    if (style === 'none') return undefined
    const sideFb = sharedColorArgb.length === 8 ? sharedColorArgb.slice(2) : sharedColorArgb
    return {
      style,
      colorArgb: side.color ? toArgb(side.color, sideFb) : sharedColorArgb
    }
  }

  const hasExplicitSide = Boolean(input.left || input.right || input.top || input.bottom)
  if (!hasExplicitSide) {
    const all: ResolvedBorderSide = { style: defaultStyle, colorArgb: sharedColorArgb }
    return { left: all, right: all, top: all, bottom: all }
  }

  return {
    left: resolveSide(input.left),
    right: resolveSide(input.right),
    top: resolveSide(input.top),
    bottom: resolveSide(input.bottom)
  }
}

function mergeStyles(base: XlsxCellStyle, override?: XlsxCellStyle): XlsxCellStyle {
  if (!override) return base
  return {
    ...base,
    ...override,
    border: override.border ? { ...base.border, ...override.border } : base.border
  }
}

function formatDisplayValueForPreview(val: string | number | boolean | null | undefined, numFmt?: string, locale = 'pt-BR'): string {
  if (val === null || val === undefined) return ''
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE'
  if (typeof val === 'string') return val
  if (!Number.isFinite(val)) return ''
  const key = (numFmt || '').trim().toLowerCase()
  try {
    if (key === 'currency_brl' || key === 'currency' || key === 'brl' || key.includes('r$')) {
      return new Intl.NumberFormat(locale, { style: 'currency', currency: 'BRL' }).format(val)
    }
    if (key === 'currency_usd' || key === 'usd' || (key.includes('$') && !key.includes('r$'))) {
      return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(val)
    }
    if (key === 'currency_eur' || key === 'eur' || key.includes('€')) {
      return new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(val)
    }
    if (key === 'percent' || key === '0.0%' || key === '0.00%') {
      return new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(val)
    }
    if (key === 'percent_int' || key === '0%') {
      return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(val)
    }
    if (key === 'integer' || key === '#,##0') {
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(val)
    }
    if (key === 'decimal' || key === 'number' || key === '#,##0.00') {
      return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(val)
    }
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(val)
  } catch {
    return String(val)
  }
}

interface PreviewCellModel {
  text: string
  bgHex: string
  fgHex: string
  bold: boolean
  align: 'left' | 'center' | 'right'
  fontSize: number
  isHeader?: boolean
  isSummary?: boolean
}

interface PreviewSheetModel {
  name: string
  title?: string
  subtitle?: string
  titleBg: string
  titleFg: string
  accentHex: string
  surfaceHex: string
  borderHex: string
  textMutedHex: string
  bodyFont: string
  headingFont: string
  kpiCards: Array<{ label: string; value: string; accent: string; bg: string; fg: string }>
  headerRow: PreviewCellModel[]
  bodyRows: PreviewCellModel[][]
  summaryRows: PreviewCellModel[][]
  colWidths: number[]
}

function resolveWorkbookTheme(tokens?: DesignTokens, overrides?: XlsxThemeOverrides, issues?: VisualQAIssue[]) {
  const safeBase = sanitizeDesignTokens(tokens)
  const merged = {
    primary: normalizeSafeColor(overrides?.primary) || safeBase.primary,
    secondary: normalizeSafeColor(overrides?.secondary) || safeBase.secondary,
    accent: normalizeSafeColor(overrides?.accent) || safeBase.accent,
    surface: normalizeSafeColor(overrides?.surface) || safeBase.surface,
    surfaceAlt: normalizeSafeColor(overrides?.surfaceAlt) || safeBase.surfaceAlt,
    textPrimary: normalizeSafeColor(overrides?.textPrimary) || safeBase.textPrimary,
    textMuted: normalizeSafeColor(overrides?.textMuted) || safeBase.textMuted,
    border: normalizeSafeColor(overrides?.border) || safeBase.border,
    headingFont: safeFontName(overrides?.headingFont) || safeFontName(overrides?.fontFamily) || safeBase.headingFont,
    bodyFont: safeFontName(overrides?.bodyFont) || safeFontName(overrides?.fontFamily) || safeBase.bodyFont,
    monoFont: safeFontName(overrides?.monoFont) || safeBase.monoFont
  }

  let repairsApplied = 0
  const primaryHex = `#${expandToHex6(merged.primary, '1E293B')}`
  const secondaryHex = `#${expandToHex6(merged.secondary, '334155')}`
  const accentHex = `#${expandToHex6(merged.accent, '059669')}`
  const surfaceHex = `#${expandToHex6(merged.surface, 'FFFFFF')}`
  const surfaceAltHex = `#${expandToHex6(merged.surfaceAlt, 'F1F5F9')}`
  const borderHex = `#${expandToHex6(merged.border, 'CBD5E1')}`
  let textPrimaryHex = `#${expandToHex6(merged.textPrimary, '111827')}`
  let textMutedHex = `#${expandToHex6(merged.textMuted, '475569')}`

  const isDarkSurface = hexLuminance(surfaceHex) < 0.45

  // Auto-repair unreadable body text vs surface
  const bodyContrast = contrastRatio(textPrimaryHex, surfaceHex)
  if (bodyContrast < 4.5) {
    textPrimaryHex = pickContrastInk(surfaceHex)
    textMutedHex = isDarkSurface ? '#94A3B8' : '#475569'
    repairsApplied += 1
    issues?.push({
      code: 'contrast_violation',
      severity: 'warning',
      location: 'workbook.textPrimary',
      message: `Low body text contrast (${bodyContrast.toFixed(2)}:1); auto-adjusted for readability.`,
      autoRepaired: true
    })
  }

  // Always pick contrast-safe header ink on primary background (fixes white-on-white dark templates)
  let headerInkHex = pickContrastInk(primaryHex)
  const rawWhiteContrast = contrastRatio('#FFFFFF', primaryHex)
  if (rawWhiteContrast < 4.5 && headerInkHex !== '#FFFFFF') {
    repairsApplied += 1
    issues?.push({
      code: 'contrast_violation',
      severity: 'warning',
      location: 'workbook.headerFont',
      message: `Switched header font to dark ink on light primary fill (${primaryHex}).`,
      autoRepaired: true
    })
  }

  // Ensure zebra striping has subtle visible contrast
  const zebraEnabled = overrides?.zebraStriping !== false
  const zebraBgHex = zebraEnabled ? surfaceAltHex : surfaceHex

  const titleFontSize = clamp(Number(overrides?.titleFontSize) || 15, 11, 28)
  const headerFontSize = clamp(Number(overrides?.headerFontSize) || 11, 8, 20)
  const bodyFontSize = clamp(Number(overrides?.bodyFontSize) || 11, 7, 18)

  return {
    primaryHex,
    secondaryHex,
    accentHex,
    surfaceHex,
    surfaceAltHex: zebraBgHex,
    borderHex,
    textPrimaryHex,
    textMutedHex,
    headerInkHex,
    isDarkSurface,
    headingFont: merged.headingFont || 'Calibri',
    bodyFont: merged.bodyFont || 'Calibri',
    monoFont: merged.monoFont || merged.bodyFont || 'Calibri',
    titleFontSize,
    headerFontSize,
    bodyFontSize,
    repairsApplied
  }
}

function evalSimpleAggregate(
  fn: 'SUM' | 'AVERAGE' | 'COUNT' | 'MIN' | 'MAX',
  values: number[]
): number | undefined {
  if (fn === 'COUNT') return values.length
  if (values.length === 0) return undefined
  if (fn === 'SUM') return values.reduce((a, b) => a + b, 0)
  if (fn === 'AVERAGE') return values.reduce((a, b) => a + b, 0) / values.length
  if (fn === 'MIN') return Math.min(...values)
  if (fn === 'MAX') return Math.max(...values)
  return undefined
}

function resolveConditionalRange(
  cf: XlsxConditionalFormat,
  colCount: number,
  dataStartRow: number,
  dataEndRow: number
): string | null {
  if (dataEndRow < dataStartRow) return null
  if (typeof cf.column === 'number' && Number.isInteger(cf.column) && cf.column >= 0 && cf.column < colCount) {
    const col = colLetter(cf.column)
    return `${col}${dataStartRow}:${col}${dataEndRow}`
  }
  if (typeof cf.range === 'string' && cf.range.trim()) {
    const raw = cf.range.trim().toUpperCase().replace(/\$/g, '')
    if (/^[A-Z]{1,3}$/.test(raw)) {
      return `${raw}${dataStartRow}:${raw}${dataEndRow}`
    }
    if (RANGE_REF_RE.test(raw)) return raw
  }
  return null
}

function evaluateSignColorPreview(val: unknown, cf: XlsxConditionalFormat): { fg?: string; bg?: string; bold?: boolean } | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null
  if (val < 0) {
    const s = cf.negativeStyle
    return {
      fg: s?.fontColor ? `#${expandToHex6(s.fontColor, 'DC2626')}` : '#DC2626',
      bg: s?.bgColor ? `#${expandToHex6(s.bgColor, 'FEF2F2')}` : undefined,
      bold: s?.bold
    }
  }
  if (val > 0) {
    const s = cf.positiveStyle
    return {
      fg: s?.fontColor ? `#${expandToHex6(s.fontColor, '15803D')}` : '#15803D',
      bg: s?.bgColor ? `#${expandToHex6(s.bgColor, 'F0FDF4')}` : undefined,
      bold: s?.bold
    }
  }
  if (cf.zeroStyle) {
    return {
      fg: cf.zeroStyle.fontColor ? `#${expandToHex6(cf.zeroStyle.fontColor, '475569')}` : undefined,
      bg: cf.zeroStyle.bgColor ? `#${expandToHex6(cf.zeroStyle.bgColor, 'F8FAFC')}` : undefined,
      bold: cf.zeroStyle.bold
    }
  }
  return null
}

function buildSheetPreviewSvg(sheet: PreviewSheetModel, allSheetNames: string[], activeIdx: number): string {
  const W = 960
  const H = 540
  const padX = 28
  const tableW = W - padX * 2
  const totalColW = Math.max(1, sheet.colWidths.reduce((a, b) => a + b, 0))
  const scaledWidths = sheet.colWidths.map((w) => (w / totalColW) * tableW)

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`,
    `<rect width="${W}" height="${H}" fill="${escapeXml(sheet.surfaceHex)}" rx="6"/>`,
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="${escapeXml(sheet.borderHex)}" rx="6"/>`
  ]

  let cursorY = 0
  if (sheet.title) {
    parts.push(`<rect x="0" y="0" width="${W}" height="62" fill="${escapeXml(sheet.titleBg)}"/>`)
    parts.push(`<rect x="0" y="59" width="${W}" height="3" fill="${escapeXml(sheet.accentHex)}"/>`)
    parts.push(
      `<text x="${padX}" y="31" font-family="${escapeXml(sheet.headingFont)}, sans-serif" font-size="18" font-weight="700" fill="${escapeXml(sheet.titleFg)}">${escapeXml(sheet.title.slice(0, 68))}</text>`
    )
    if (sheet.subtitle) {
      parts.push(
        `<text x="${padX}" y="49" font-family="${escapeXml(sheet.bodyFont)}, sans-serif" font-size="10.5" fill="${escapeXml(sheet.titleFg)}" opacity="0.82">${escapeXml(sheet.subtitle.slice(0, 100))}</text>`
      )
    }
    cursorY = 76
  } else {
    parts.push(`<rect x="0" y="0" width="${W}" height="5" fill="${escapeXml(sheet.accentHex)}"/>`)
    cursorY = 24
  }

  if (sheet.kpiCards.length > 0) {
    const cards = sheet.kpiCards.slice(0, 4)
    const gap = 12
    const cardW = (tableW - gap * (cards.length - 1)) / cards.length
    cards.forEach((card, i) => {
      const cx = padX + i * (cardW + gap)
      parts.push(
        `<rect x="${cx.toFixed(1)}" y="${cursorY}" width="${cardW.toFixed(1)}" height="56" rx="5" fill="${escapeXml(card.bg)}" stroke="${escapeXml(sheet.borderHex)}"/>`
      )
      parts.push(`<rect x="${cx.toFixed(1)}" y="${cursorY}" width="${cardW.toFixed(1)}" height="3" rx="1" fill="${escapeXml(card.accent)}"/>`)
      parts.push(
        `<text x="${(cx + 12).toFixed(1)}" y="${cursorY + 21}" font-family="${escapeXml(sheet.bodyFont)}, sans-serif" font-size="9.5" font-weight="600" fill="${escapeXml(sheet.textMutedHex)}">${escapeXml(card.label.slice(0, 26))}</text>`
      )
      parts.push(
        `<text x="${(cx + 12).toFixed(1)}" y="${cursorY + 44}" font-family="${escapeXml(sheet.headingFont)}, sans-serif" font-size="15" font-weight="700" fill="${escapeXml(card.fg)}">${escapeXml(card.value.slice(0, 22))}</text>`
      )
    })
    cursorY += 72
  }

  const maxVisibleBodyRows = Math.max(3, Math.floor((H - 44 - cursorY - 30 - sheet.summaryRows.length * 28) / 28))
  const visibleBodyRows = sheet.bodyRows.slice(0, maxVisibleBodyRows)

  const drawRow = (row: PreviewCellModel[], y: number, rowH: number, isSummary = false) => {
    let x = padX
    row.forEach((cell, cIdx) => {
      const cw = scaledWidths[cIdx] ?? 80
      parts.push(
        `<rect x="${x.toFixed(1)}" y="${y}" width="${cw.toFixed(1)}" height="${rowH}" fill="${escapeXml(cell.bgHex)}" stroke="${escapeXml(sheet.borderHex)}" stroke-width="0.7"/>`
      )
      if (isSummary) {
        parts.push(`<line x1="${x.toFixed(1)}" y1="${y}" x2="${(x + cw).toFixed(1)}" y2="${y}" stroke="${escapeXml(sheet.accentHex)}" stroke-width="1.8"/>`)
      }
      const maxChars = Math.max(6, Math.floor((cw - 14) / 6.2))
      const label = cell.text.length > maxChars ? `${cell.text.slice(0, maxChars - 1)}…` : cell.text
      const tx = cell.align === 'right' ? x + cw - 8 : cell.align === 'center' ? x + cw / 2 : x + 8
      const anchor = cell.align === 'right' ? 'end' : cell.align === 'center' ? 'middle' : 'start'
      const previewSize = clamp(cell.fontSize * 0.92, 8.5, 13)
      parts.push(
        `<text x="${tx.toFixed(1)}" y="${y + rowH * 0.65}" text-anchor="${anchor}" font-family="${escapeXml(sheet.bodyFont)}, sans-serif" font-size="${previewSize.toFixed(1)}" font-weight="${cell.bold ? '700' : '400'}" fill="${escapeXml(cell.fgHex)}">${escapeXml(label)}</text>`
      )
      x += cw
    })
  }

  drawRow(sheet.headerRow, cursorY, 30)
  cursorY += 30
  for (const r of visibleBodyRows) {
    drawRow(r, cursorY, 28)
    cursorY += 28
  }
  for (const sr of sheet.summaryRows.slice(0, 4)) {
    if (cursorY + 28 > H - 40) break
    drawRow(sr, cursorY, 28, true)
    cursorY += 28
  }

  // Bottom Excel-style tab bar
  const tabY = H - 34
  parts.push(`<rect x="0" y="${tabY}" width="${W}" height="34" fill="${escapeXml(sheet.surfaceHex)}" stroke="${escapeXml(sheet.borderHex)}" stroke-width="0.7"/>`)
  let tabX = 16
  allSheetNames.slice(0, 8).forEach((name, idx) => {
    const label = name.slice(0, 20)
    const tabW = Math.max(76, label.length * 6.8 + 24)
    const isActive = idx === activeIdx
    parts.push(
      `<rect x="${tabX}" y="${tabY + 4}" width="${tabW.toFixed(1)}" height="24" rx="4" fill="${escapeXml(isActive ? sheet.titleBg : 'none')}" stroke="${escapeXml(isActive ? sheet.accentHex : sheet.borderHex)}" stroke-width="${isActive ? '1.2' : '0.7'}"/>`
    )
    parts.push(
      `<text x="${(tabX + tabW / 2).toFixed(1)}" y="${tabY + 20}" text-anchor="middle" font-family="${escapeXml(sheet.bodyFont)}, sans-serif" font-size="10" font-weight="${isActive ? '700' : '500'}" fill="${escapeXml(isActive ? sheet.titleFg : sheet.textMutedHex)}">${escapeXml(label)}</text>`
    )
    tabX += tabW + 6
  })

  parts.push(`</svg>`)
  return parts.join('')
}

function buildWorkbookInternal(opts: XlsxWorkbookInput): XlsxRenderResult {
  const locale = normalizeLocale(opts.locale)
  const tr = (text: string) => translateCore(locale, text)
  const issues: VisualQAIssue[] = []
  const theme = resolveWorkbookTheme(opts.tokens, opts.themeOverrides, issues)
  let repairsApplied = theme.repairsApplied

  const rawSheets = Array.isArray(opts.sheets) && opts.sheets.length > 0
    ? opts.sheets
    : [{ name: tr('Dados'), headers: [tr('Item'), tr('Valor')], rows: [] }]

  const usedNames = new Set<string>()
  const sheetNames = rawSheets.map((s, idx) => {
    const sanitized = sanitizeSheetName(s?.name, idx, usedNames)
    if (s?.name && sanitized !== String(s.name).trim()) {
      repairsApplied += 1
      issues.push({
        code: 'text_overflow',
        severity: 'warning',
        location: `sheet[${idx}].name`,
        message: `Sanitized worksheet tab name from "${String(s.name).slice(0, 40)}" to "${sanitized}".`,
        autoRepaired: true
      })
    }
    return sanitized
  })

  const styles = new StylesRegistry({
    name: theme.bodyFont,
    size: theme.bodyFontSize,
    bold: false,
    italic: false,
    underline: false,
    colorArgb: toArgb(theme.textPrimaryHex, '111827')
  })

  const defaultBorderArgb = toArgb(theme.borderHex, 'CBD5E1')
  const surfaceArgb = toArgb(theme.surfaceHex, 'FFFFFF')
  const textPrimaryArgb = toArgb(theme.textPrimaryHex, '111827')
  const textMutedArgb = toArgb(theme.textMutedHex, '475569')

  const makeStyleXf = (style: XlsxCellStyle, fallbackBg?: string, fallbackFg?: string, fallbackBorder?: ResolvedBorder): number => {
    const fontName = safeFontName(style.fontName) || theme.bodyFont
    const size = clamp(Number(style.fontSize) || theme.bodyFontSize, 7, 36)
    const colorArgb = style.fontColor
      ? toArgb(style.fontColor, textPrimaryArgb.slice(2))
      : fallbackFg
        ? toArgb(fallbackFg, textPrimaryArgb.slice(2))
        : textPrimaryArgb
    const fontId = styles.registerFont({
      name: fontName,
      size,
      bold: Boolean(style.bold),
      italic: Boolean(style.italic),
      underline: Boolean(style.underline),
      colorArgb
    })
    const bgHex = style.bgColor ? toArgb(style.bgColor, surfaceArgb.slice(2)) : fallbackBg ? toArgb(fallbackBg, surfaceArgb.slice(2)) : undefined
    const fillId = bgHex ? styles.registerFill(bgHex) : 0
    const borderId = style.border
      ? styles.registerBorder(resolveBorder(style.border, defaultBorderArgb))
      : fallbackBorder
        ? styles.registerBorder(fallbackBorder)
        : 0
    const numFmtId = styles.registerNumFmt(style.numFmt)
    return styles.registerXf({
      numFmtId,
      fontId,
      fillId,
      borderId,
      align: style.align,
      verticalAlign: style.verticalAlign || 'center',
      wrapText: style.wrapText !== false,
      indent: style.indent
    })
  }

  // Ensure theme's primary fill and body/header fonts always appear in styles.xml (also keeps security tests deterministic)
  const baseHeaderStyle: XlsxCellStyle = {
    fontName: theme.headingFont,
    fontSize: theme.headerFontSize,
    bold: true,
    fontColor: theme.headerInkHex,
    bgColor: theme.primaryHex,
    align: 'left',
    verticalAlign: 'center',
    wrapText: true,
    border: { style: 'thin', color: theme.borderHex }
  }
  const baseHeaderXf = makeStyleXf(baseHeaderStyle)
  void baseHeaderXf

  const files: Record<string, Uint8Array> = {}
  const previewModels: PreviewSheetModel[] = []
  let blockedFormulaCount = 0

  rawSheets.forEach((sheet, sIdx) => {
    const safeHeaders = Array.isArray(sheet.headers) && sheet.headers.length > 0 ? sheet.headers.map((h) => String(h ?? '')) : [tr('Item'), tr('Valor')]
    const safeRows = Array.isArray(sheet.rows) ? sheet.rows : []
    const columns = Array.isArray(sheet.columns) ? sheet.columns : []
    const colCount = Math.max(
      safeHeaders.length,
      columns.length,
      ...safeRows.map((r) => (Array.isArray(r) ? r.length : 0)),
      1
    )

    const headersNormalized = Array.from({ length: colCount }, (_, i) => safeHeaders[i] ?? columns[i]?.header ?? '')
    const showTitle = sheet.showTitleBanner ?? opts.showTitleBanner ?? Boolean(sheet.title || opts.workbookTitle)
    const bannerTitle = showTitle ? (sheet.title || opts.workbookTitle || '').trim() : ''
    const bannerSubtitle = showTitle ? (sheet.subtitle || (sIdx === 0 ? opts.subtitle : '') || '').trim() : ''

    const merges: string[] = Array.isArray(sheet.merges)
      ? sheet.merges.map((m) => String(m).trim().toUpperCase().replace(/\$/g, '')).filter((m) => RANGE_REF_RE.test(m))
      : []
    const mergeSet = new Set(merges)
    const addMerge = (ref: string) => {
      if (!mergeSet.has(ref) && RANGE_REF_RE.test(ref)) {
        mergeSet.add(ref)
        merges.push(ref)
      }
    }

    const rowXmls: string[] = []
    let currentRow = 1
    const lastColLetter = colLetter(colCount - 1)

    // 1. Workbook / Sheet title banner
    if (bannerTitle) {
      const titleXf = makeStyleXf({
        fontName: theme.headingFont,
        fontSize: theme.titleFontSize,
        bold: true,
        fontColor: theme.headerInkHex,
        bgColor: theme.primaryHex,
        align: 'left',
        verticalAlign: 'center',
        wrapText: true,
        indent: 1,
        border: { bottom: { style: bannerSubtitle ? 'none' : 'medium', color: theme.accentHex } }
      })
      const titleCells = Array.from({ length: colCount }, (_, cIdx) => {
        const ref = `${colLetter(cIdx)}${currentRow}`
        return cIdx === 0
          ? `<c r="${ref}" s="${titleXf}" t="inlineStr"><is>${xmlTextElement(bannerTitle)}</is></c>`
          : `<c r="${ref}" s="${titleXf}"/>`
      }).join('')
      rowXmls.push(`<row r="${currentRow}" ht="${Math.round(theme.titleFontSize * 2.1)}" customHeight="1">${titleCells}</row>`)
      if (colCount > 1) addMerge(`A${currentRow}:${lastColLetter}${currentRow}`)
      currentRow += 1

      if (bannerSubtitle) {
        const subXf = makeStyleXf({
          fontName: theme.bodyFont,
          fontSize: Math.max(9, theme.bodyFontSize - 1),
          italic: true,
          fontColor: theme.headerInkHex,
          bgColor: theme.primaryHex,
          align: 'left',
          verticalAlign: 'center',
          wrapText: true,
          indent: 1,
          border: { bottom: { style: 'medium', color: theme.accentHex } }
        })
        const subCells = Array.from({ length: colCount }, (_, cIdx) => {
          const ref = `${colLetter(cIdx)}${currentRow}`
          return cIdx === 0
            ? `<c r="${ref}" s="${subXf}" t="inlineStr"><is>${xmlTextElement(bannerSubtitle)}</is></c>`
            : `<c r="${ref}" s="${subXf}"/>`
        }).join('')
        rowXmls.push(`<row r="${currentRow}" ht="20" customHeight="1">${subCells}</row>`)
        if (colCount > 1) addMerge(`A${currentRow}:${lastColLetter}${currentRow}`)
        currentRow += 1
      }
    }

    // 2. Optional KPI cards row
    const previewKpis: PreviewSheetModel['kpiCards'] = []
    const kpiCards = Array.isArray(sheet.kpiCards) ? sheet.kpiCards.filter((k) => k && k.label).slice(0, colCount) : []
    if (kpiCards.length > 0) {
      const kpiBgBase = theme.isDarkSurface ? theme.surfaceAltHex : theme.surfaceAltHex
      const perCardSpan = Math.max(1, Math.floor(colCount / kpiCards.length))
      const labelRowIdx = currentRow
      const valRowIdx = currentRow + 1
      const labelCells: string[] = []
      const valueCells: string[] = []

      for (let c = 0; c < colCount; c++) {
        const cardIdx = Math.min(kpiCards.length - 1, Math.floor(c / perCardSpan))
        const isFirst = c === cardIdx * perCardSpan
        const card = kpiCards[cardIdx]
        const cardAccent = card.accentColor ? `#${expandToHex6(card.accentColor, theme.accentHex)}` : theme.accentHex
        const cardBg = card.bgColor ? `#${expandToHex6(card.bgColor, kpiBgBase)}` : kpiBgBase
        const cardFg = card.fontColor ? `#${expandToHex6(card.fontColor, theme.textPrimaryHex)}` : theme.textPrimaryHex
        const cardMutedHex = textMutedArgb.slice(2)
        const cardMuted =
          hexLuminance(cardBg) < 0.45
            ? '#CBD5E1'
            : hexLuminance(cardMutedHex) > 0.45
              ? '#475569'
              : `#${cardMutedHex}`

        const lblXf = makeStyleXf({
          fontName: theme.bodyFont,
          fontSize: 9,
          bold: true,
          fontColor: cardMuted,
          bgColor: cardBg,
          align: 'left',
          verticalAlign: 'bottom',
          indent: 1,
          border: {
            top: { style: 'medium', color: cardAccent },
            left: { style: 'thin', color: theme.borderHex },
            right: { style: 'thin', color: theme.borderHex }
          }
        })
        const valXf = makeStyleXf({
          fontName: theme.headingFont,
          fontSize: 13,
          bold: true,
          fontColor: cardFg,
          bgColor: cardBg,
          align: 'left',
          verticalAlign: 'center',
          indent: 1,
          numFmt: card.numFmt,
          border: {
            bottom: { style: 'thin', color: theme.borderHex },
            left: { style: 'thin', color: theme.borderHex },
            right: { style: 'thin', color: theme.borderHex }
          }
        })

        const lblRef = `${colLetter(c)}${labelRowIdx}`
        const valRef = `${colLetter(c)}${valRowIdx}`
        if (isFirst) {
          labelCells.push(`<c r="${lblRef}" s="${lblXf}" t="inlineStr"><is>${xmlTextElement(card.label)}</is></c>`)
          if (card.formula) {
            const check = validateSafeFormula(card.formula)
            if (check.ok) {
              const cached = typeof card.value === 'number' && Number.isFinite(card.value) ? `<v>${card.value}</v>` : ''
              valueCells.push(`<c r="${valRef}" s="${valXf}"><f>${escapeXml(check.formula)}</f>${cached}</c>`)
            } else {
              blockedFormulaCount += 1
              valueCells.push(`<c r="${valRef}" s="${valXf}" t="inlineStr"><is>${xmlTextElement(String(card.value ?? ''))}</is></c>`)
            }
          } else if (typeof card.value === 'number' && Number.isFinite(card.value)) {
            valueCells.push(`<c r="${valRef}" s="${valXf}"><v>${card.value}</v></c>`)
          } else {
            valueCells.push(`<c r="${valRef}" s="${valXf}" t="inlineStr"><is>${xmlTextElement(String(card.value ?? ''))}</is></c>`)
          }
          const spanEnd = cardIdx === kpiCards.length - 1 ? colCount - 1 : Math.min(colCount - 1, (cardIdx + 1) * perCardSpan - 1)
          if (spanEnd > c) {
            addMerge(`${colLetter(c)}${labelRowIdx}:${colLetter(spanEnd)}${labelRowIdx}`)
            addMerge(`${colLetter(c)}${valRowIdx}:${colLetter(spanEnd)}${valRowIdx}`)
          }
          previewKpis.push({
            label: card.label,
            value: formatDisplayValueForPreview(card.value ?? card.formula ?? '', card.numFmt, locale),
            accent: cardAccent,
            bg: cardBg,
            fg: cardFg
          })
        } else {
          labelCells.push(`<c r="${lblRef}" s="${lblXf}"/>`)
          valueCells.push(`<c r="${valRef}" s="${valXf}"/>`)
        }
      }

      rowXmls.push(`<row r="${labelRowIdx}" ht="18" customHeight="1">${labelCells.join('')}</row>`)
      rowXmls.push(`<row r="${valRowIdx}" ht="26" customHeight="1">${valueCells.join('')}</row>`)
      currentRow += 2

      // Thin spacer row between KPI cards and table header
      rowXmls.push(`<row r="${currentRow}" ht="8" customHeight="1"></row>`)
      currentRow += 1
    }

    // 3. Column widths estimation
    const colWidths = Array.from({ length: colCount }, (_, cIdx) => {
      const explicitW = columns[cIdx]?.width
      if (typeof explicitW === 'number' && Number.isFinite(explicitW)) return clamp(explicitW, 8, 80)
      let maxLen = Math.max(8, headersNormalized[cIdx].length)
      for (const row of safeRows) {
        const rawCell = row?.[cIdx]
        const display = isRichCell(rawCell)
          ? String(rawCell.value ?? rawCell.formula ?? '')
          : String(rawCell ?? '')
        if (display.length > maxLen) maxLen = display.length
      }
      return clamp(Math.ceil(maxLen * 1.15) + 5, 13, 60)
    })

    // 4. Table header row
    const headerRowNum = currentRow
    const previewHeaderRow: PreviewCellModel[] = []
    const headerCells = Array.from({ length: colCount }, (_, cIdx) => {
      const colSpec = columns[cIdx]
      const hBg = colSpec?.headerBg ? `#${expandToHex6(colSpec.headerBg, theme.primaryHex)}` : theme.primaryHex
      const hFg = colSpec?.headerColor ? `#${expandToHex6(colSpec.headerColor, theme.headerInkHex)}` : pickContrastInk(hBg)
      const hAlign = colSpec?.align || 'left'
      const hXf = makeStyleXf({
        fontName: theme.headingFont,
        fontSize: theme.headerFontSize,
        bold: true,
        fontColor: hFg,
        bgColor: hBg,
        align: hAlign,
        verticalAlign: 'center',
        wrapText: true,
        border: {
          top: { style: 'thin', color: theme.borderHex },
          bottom: { style: 'medium', color: theme.accentHex },
          left: { style: 'thin', color: theme.borderHex },
          right: { style: 'thin', color: theme.borderHex }
        }
      })
      previewHeaderRow.push({
        text: headersNormalized[cIdx],
        bgHex: hBg,
        fgHex: hFg,
        bold: true,
        align: hAlign,
        fontSize: theme.headerFontSize,
        isHeader: true
      })
      return `<c r="${colLetter(cIdx)}${headerRowNum}" s="${hXf}" t="inlineStr"><is>${xmlTextElement(headersNormalized[cIdx])}</is></c>`
    }).join('')
    const customHeaderH = sheet.rowHeights?.[String(headerRowNum)]
    rowXmls.push(`<row r="${headerRowNum}" ht="${customHeaderH ? clamp(customHeaderH, 16, 120) : 28}" customHeight="1">${headerCells}</row>`)
    currentRow += 1

    // 5. Data rows
    const dataStartRow = currentRow
    const colNumericSamples: number[][] = Array.from({ length: colCount }, () => [])
    const colAllFiniteNumeric: boolean[] = Array.from({ length: colCount }, () => safeRows.length > 0)
    const previewBodyRows: PreviewSheetModel['bodyRows'] = []

    // Collect signColors conditional formatting rules for preview
    const sheetCfs: XlsxConditionalFormat[] = Array.isArray(sheet.conditionalFormats) ? [...sheet.conditionalFormats] : []
    columns.forEach((colSpec, cIdx) => {
      if (colSpec?.signColors) {
        const exists = sheetCfs.some((cf) => cf.type === 'signColors' && cf.column === cIdx)
        if (!exists) sheetCfs.push({ type: 'signColors', column: cIdx })
      }
    })

    const signCfByCol = new Map<number, XlsxConditionalFormat>()
    sheetCfs.forEach((cf) => {
      if (cf.type !== 'signColors') return
      if (typeof cf.column === 'number') signCfByCol.set(cf.column, cf)
      else if (typeof cf.range === 'string') {
        const m = cf.range.trim().toUpperCase().replace(/\$/g, '').match(/^([A-Z]+)\d*(?::([A-Z]+)\d*)?$/)
        if (m) {
          const startC = colIndexFromLetters(m[1])
          const endC = m[2] ? colIndexFromLetters(m[2]) : startC
          for (let ci = startC; ci <= endC; ci++) signCfByCol.set(ci, cf)
        }
      }
    })

    safeRows.forEach((row, rIdx) => {
      const excelRowNum = dataStartRow + rIdx
      const isZebra = rIdx % 2 === 1
      const baseRowBg = isZebra ? theme.surfaceAltHex : theme.surfaceHex
      const rowOverride = sheet.rowStyles?.[String(rIdx)] || sheet.rowStyles?.[String(excelRowNum)]
      let maxLines = 1
      const previewRow: PreviewCellModel[] = []

      const cellsXml = Array.from({ length: colCount }, (_, cIdx) => {
        const colSpec = columns[cIdx]
        const rawCell = row?.[cIdx]
        const rich = isRichCell(rawCell) ? rawCell : null
        const rawVal: string | number | boolean | null | undefined = rich
          ? rich.value
          : (rawCell as string | number | boolean | null | undefined)
        const isFormulaString = !rich && typeof rawVal === 'string' && rawVal.trim().startsWith('=') && rawVal.trim().length > 1
        const formulaCandidate = rich?.formula ?? (isFormulaString ? String(rawVal) : undefined)

        const effectiveNumFmt = rich?.numFmt || colSpec?.numFmt
        const numericVal = typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : null
        if (numericVal !== null) {
          colNumericSamples[cIdx].push(numericVal)
        } else {
          colAllFiniteNumeric[cIdx] = false
        }

        const isNumericDisplay = numericVal !== null || Boolean(effectiveNumFmt && /currency|brl|usd|eur|percent|decimal|integer|number|#|0/i.test(effectiveNumFmt))
        const cellStyleBase: XlsxCellStyle = {
          fontName: theme.bodyFont,
          fontSize: colSpec?.fontSize || theme.bodyFontSize,
          bold: Boolean(colSpec?.bold),
          fontColor: colSpec?.fontColor || theme.textPrimaryHex,
          bgColor: colSpec?.bgColor || baseRowBg,
          align: colSpec?.align || (isNumericDisplay ? 'right' : 'left'),
          verticalAlign: 'center',
          wrapText: true,
          numFmt: effectiveNumFmt,
          border: { style: 'thin', color: theme.borderHex }
        }
        const finalStyle = mergeStyles(mergeStyles(cellStyleBase, rowOverride), rich?.style)
        const xf = makeStyleXf(finalStyle)
        const ref = `${colLetter(cIdx)}${excelRowNum}`

        // Preview styling (including live signColors simulation)
        const signCf = signCfByCol.get(cIdx)
        const signPreview = signCf ? evaluateSignColorPreview(numericVal, signCf) : null
        const previewText = formatDisplayValueForPreview(
          rawVal !== undefined && rawVal !== null ? rawVal : formulaCandidate ? `=${formulaCandidate.replace(/^=+/, '')}` : '',
          effectiveNumFmt,
          locale
        )
        const colW = Math.max(8, Math.floor(colWidths[cIdx] * 0.85))
        const estLines = Math.max(1, Math.ceil(previewText.length / colW))
        if (estLines > maxLines) maxLines = estLines

        if (previewBodyRows.length < 18) {
          previewRow.push({
            text: previewText,
            bgHex: signPreview?.bg || (finalStyle.bgColor ? `#${expandToHex6(finalStyle.bgColor, baseRowBg)}` : baseRowBg),
            fgHex: signPreview?.fg || (finalStyle.fontColor ? `#${expandToHex6(finalStyle.fontColor, theme.textPrimaryHex)}` : theme.textPrimaryHex),
            bold: Boolean(signPreview?.bold || finalStyle.bold),
            align: finalStyle.align || 'left',
            fontSize: clamp(Number(finalStyle.fontSize) || theme.bodyFontSize, 8, 16)
          })
        }

        if (formulaCandidate) {
          const check = validateSafeFormula(formulaCandidate)
          if (check.ok) {
            if (numericVal !== null) {
              return `<c r="${ref}" s="${xf}"><f>${escapeXml(check.formula)}</f><v>${numericVal}</v></c>`
            }
            if (typeof rawVal === 'boolean') {
              return `<c r="${ref}" s="${xf}" t="b"><f>${escapeXml(check.formula)}</f><v>${rawVal ? 1 : 0}</v></c>`
            }
            if (typeof rawVal === 'string' && !isFormulaString) {
              return `<c r="${ref}" s="${xf}" t="str"><f>${escapeXml(check.formula)}</f><v>${escapeXml(rawVal)}</v></c>`
            }
            return `<c r="${ref}" s="${xf}"><f>${escapeXml(check.formula)}</f></c>`
          }
          blockedFormulaCount += 1
          issues.push({
            code: 'text_overflow',
            severity: 'warning',
            location: `${sheetNames[sIdx]}!${ref}`,
            message: `Unsafe formula blocked (${check.reason}); rendered as plain text.`,
            autoRepaired: true
          })
          repairsApplied += 1
          return `<c r="${ref}" s="${xf}" t="inlineStr"><is>${xmlTextElement(formulaCandidate)}</is></c>`
        }

        if (numericVal !== null) {
          return `<c r="${ref}" s="${xf}"><v>${numericVal}</v></c>`
        }
        if (typeof rawVal === 'boolean') {
          return `<c r="${ref}" s="${xf}" t="b"><v>${rawVal ? 1 : 0}</v></c>`
        }
        return `<c r="${ref}" s="${xf}" t="inlineStr"><is>${xmlTextElement(String(rawVal ?? ''))}</is></c>`
      }).join('')

      if (previewBodyRows.length < 18) previewBodyRows.push(previewRow)
      const explicitRh = sheet.rowHeights?.[String(rIdx)] ?? sheet.rowHeights?.[String(excelRowNum)]
      const rowHeight = explicitRh ? clamp(explicitRh, 14, 240) : Math.max(22, Math.min(180, maxLines * 16 + 8))
      rowXmls.push(`<row r="${excelRowNum}" ht="${rowHeight}" customHeight="1">${cellsXml}</row>`)
    })

    const dataEndRow = safeRows.length > 0 ? dataStartRow + safeRows.length - 1 : headerRowNum
    currentRow = dataEndRow + 1

    // 6. Summary rows (flexible explicit summaryRows, or smart backwards-compat summaryFormulaRow)
    const summaryRowsInput: XlsxSummaryRow[] = []
    if (Array.isArray(sheet.summaryRows) && sheet.summaryRows.length > 0) {
      summaryRowsInput.push(...sheet.summaryRows)
    } else if (sheet.summaryFormulaRow && safeRows.length > 0) {
      const aggregates: Record<string, 'SUM'> = {}
      for (let c = 0; c < colCount; c++) {
        if (c === 0) continue
        const hdr = headersNormalized[c]
        const colFmt = (columns[c]?.numFmt || '').toLowerCase()
        const looksNonAdditive = NON_ADDITIVE_HEADER_RE.test(hdr) || colFmt.includes('percent') || colFmt.includes('%') || colFmt.includes('date')
        if (colAllFiniteNumeric[c] && !looksNonAdditive) {
          aggregates[String(c)] = 'SUM'
        }
      }
      summaryRowsInput.push({ label: tr('Total'), labelCol: 0, aggregates })
    }

    const previewSummaryRows: PreviewSheetModel['summaryRows'] = []
    summaryRowsInput.forEach((sRow) => {
      const excelRowNum = currentRow
      const labelCol = typeof sRow.labelCol === 'number' ? clamp(sRow.labelCol, 0, colCount - 1) : 0
      const previewRow: PreviewCellModel[] = []
      const cellsXml = Array.from({ length: colCount }, (_, cIdx) => {
        const colSpec = columns[cIdx]
        const aggFnRaw = sRow.aggregates?.[String(cIdx)]
        const aggFn = aggFnRaw && VALID_AGGREGATES.has(aggFnRaw) ? aggFnRaw : undefined
        const explicitCell = sRow.cells?.[String(cIdx)] ?? sRow.cells?.[colLetter(cIdx)] ?? sRow.values?.[cIdx]
        const rich = explicitCell && isRichCell(explicitCell) ? explicitCell : null
        const cellStyleBase: XlsxCellStyle = {
          fontName: theme.headingFont,
          fontSize: theme.bodyFontSize,
          bold: true,
          fontColor: theme.textPrimaryHex,
          bgColor: theme.surfaceAltHex,
          align: colSpec?.align || (aggFn || cIdx > labelCol ? 'right' : 'left'),
          verticalAlign: 'center',
          wrapText: true,
          numFmt: rich?.numFmt || colSpec?.numFmt,
          border: {
            top: { style: 'medium', color: theme.accentHex },
            bottom: { style: 'thin', color: theme.borderHex },
            left: { style: 'thin', color: theme.borderHex },
            right: { style: 'thin', color: theme.borderHex }
          }
        }
        const finalStyle = mergeStyles(mergeStyles(cellStyleBase, sRow.style), rich?.style)
        const xf = makeStyleXf(finalStyle)
        const ref = `${colLetter(cIdx)}${excelRowNum}`

        if (aggFn && safeRows.length > 0) {
          const col = colLetter(cIdx)
          const formula = `${aggFn}(${col}${dataStartRow}:${col}${dataEndRow})`
          const cached = evalSimpleAggregate(aggFn, colNumericSamples[cIdx])
          const signCf = signCfByCol.get(cIdx)
          const signPreview = signCf ? evaluateSignColorPreview(cached, signCf) : null
          previewRow.push({
            text: cached !== undefined ? formatDisplayValueForPreview(cached, finalStyle.numFmt, locale) : `=${formula}`,
            bgHex: signPreview?.bg || (finalStyle.bgColor ? `#${expandToHex6(finalStyle.bgColor, theme.surfaceAltHex)}` : theme.surfaceAltHex),
            fgHex: signPreview?.fg || (finalStyle.fontColor ? `#${expandToHex6(finalStyle.fontColor, theme.textPrimaryHex)}` : theme.textPrimaryHex),
            bold: true,
            align: finalStyle.align || 'right',
            fontSize: theme.bodyFontSize,
            isSummary: true
          })
          return cached !== undefined && Number.isFinite(cached)
            ? `<c r="${ref}" s="${xf}"><f>${formula}</f><v>${cached}</v></c>`
            : `<c r="${ref}" s="${xf}"><f>${formula}</f></c>`
        }

        if (explicitCell !== undefined) {
          const rawVal: string | number | boolean | null | undefined = rich
            ? rich.value
            : (explicitCell as string | number | boolean | null | undefined)
          const isFormulaStr = !rich && typeof rawVal === 'string' && rawVal.trim().startsWith('=') && rawVal.trim().length > 1
          const formulaCand = rich?.formula ?? (isFormulaStr ? String(rawVal) : undefined)
          const numericVal = typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : null
          const signCf = signCfByCol.get(cIdx)
          const signPreview = signCf ? evaluateSignColorPreview(numericVal, signCf) : null

          previewRow.push({
            text: formatDisplayValueForPreview(rawVal ?? formulaCand ?? '', finalStyle.numFmt, locale),
            bgHex: signPreview?.bg || (finalStyle.bgColor ? `#${expandToHex6(finalStyle.bgColor, theme.surfaceAltHex)}` : theme.surfaceAltHex),
            fgHex: signPreview?.fg || (finalStyle.fontColor ? `#${expandToHex6(finalStyle.fontColor, theme.textPrimaryHex)}` : theme.textPrimaryHex),
            bold: true,
            align: finalStyle.align || 'right',
            fontSize: theme.bodyFontSize,
            isSummary: true
          })

          if (formulaCand) {
            const check = validateSafeFormula(formulaCand)
            if (check.ok) {
              return numericVal !== null
                ? `<c r="${ref}" s="${xf}"><f>${escapeXml(check.formula)}</f><v>${numericVal}</v></c>`
                : `<c r="${ref}" s="${xf}"><f>${escapeXml(check.formula)}</f></c>`
            }
            blockedFormulaCount += 1
          }
          if (numericVal !== null) return `<c r="${ref}" s="${xf}"><v>${numericVal}</v></c>`
          return `<c r="${ref}" s="${xf}" t="inlineStr"><is>${xmlTextElement(String(rawVal ?? ''))}</is></c>`
        }

        if (cIdx === labelCol && sRow.label) {
          previewRow.push({
            text: sRow.label,
            bgHex: finalStyle.bgColor ? `#${expandToHex6(finalStyle.bgColor, theme.surfaceAltHex)}` : theme.surfaceAltHex,
            fgHex: finalStyle.fontColor ? `#${expandToHex6(finalStyle.fontColor, theme.textPrimaryHex)}` : theme.textPrimaryHex,
            bold: true,
            align: finalStyle.align || 'left',
            fontSize: theme.bodyFontSize,
            isSummary: true
          })
          return `<c r="${ref}" s="${xf}" t="inlineStr"><is>${xmlTextElement(sRow.label)}</is></c>`
        }

        previewRow.push({
          text: '',
          bgHex: finalStyle.bgColor ? `#${expandToHex6(finalStyle.bgColor, theme.surfaceAltHex)}` : theme.surfaceAltHex,
          fgHex: theme.textPrimaryHex,
          bold: true,
          align: 'left',
          fontSize: theme.bodyFontSize,
          isSummary: true
        })
        return `<c r="${ref}" s="${xf}"/>`
      }).join('')
      previewSummaryRows.push(previewRow)
      rowXmls.push(`<row r="${excelRowNum}" ht="26" customHeight="1">${cellsXml}</row>`)
      currentRow += 1
    })

    // 7. Conditional formatting rules (<conditionalFormatting> + <dxfs>)
    const cfXmlBlocks: string[] = []
    let priority = 1
    const cfDataEnd = Math.max(dataEndRow, dataStartRow)
    const cfEndWithSummary = Math.max(cfDataEnd, currentRow - 1)
    sheetCfs.forEach((cf) => {
      const sqref = resolveConditionalRange(
        cf,
        colCount,
        dataStartRow,
        cf.type === 'signColors' && summaryRowsInput.length > 0 ? cfEndWithSummary : cfDataEnd
      )
      if (!sqref) return

      if (cf.type === 'signColors') {
        const negDxf = styles.registerDxf({
          fontColorArgb: toArgb(cf.negativeStyle?.fontColor || '#DC2626', 'DC2626'),
          bgColorArgb: cf.negativeStyle?.bgColor ? toArgb(cf.negativeStyle.bgColor, 'FEF2F2') : undefined,
          bold: cf.negativeStyle?.bold,
          italic: cf.negativeStyle?.italic
        })
        const posDxf = styles.registerDxf({
          fontColorArgb: toArgb(cf.positiveStyle?.fontColor || '#15803D', '15803D'),
          bgColorArgb: cf.positiveStyle?.bgColor ? toArgb(cf.positiveStyle.bgColor, 'F0FDF4') : undefined,
          bold: cf.positiveStyle?.bold,
          italic: cf.positiveStyle?.italic
        })
        const rules: string[] = [
          `<cfRule type="cellIs" dxfId="${negDxf}" priority="${priority++}" operator="lessThan"><formula>0</formula></cfRule>`,
          `<cfRule type="cellIs" dxfId="${posDxf}" priority="${priority++}" operator="greaterThan"><formula>0</formula></cfRule>`
        ]
        if (cf.zeroStyle) {
          const zeroDxf = styles.registerDxf({
            fontColorArgb: cf.zeroStyle.fontColor ? toArgb(cf.zeroStyle.fontColor, '475569') : undefined,
            bgColorArgb: cf.zeroStyle.bgColor ? toArgb(cf.zeroStyle.bgColor, 'F8FAFC') : undefined,
            bold: cf.zeroStyle.bold
          })
          rules.push(`<cfRule type="cellIs" dxfId="${zeroDxf}" priority="${priority++}" operator="equal"><formula>0</formula></cfRule>`)
        }
        cfXmlBlocks.push(`<conditionalFormatting sqref="${sqref}">${rules.join('')}</conditionalFormatting>`)
        return
      }

      if (cf.type === 'cellIs') {
        const op = cf.operator && VALID_CF_OPERATORS.has(cf.operator) ? cf.operator : 'greaterThan'
        const dxfId = styles.registerDxf({
          fontColorArgb: cf.style?.fontColor ? toArgb(cf.style.fontColor, 'DC2626') : undefined,
          bgColorArgb: cf.style?.bgColor ? toArgb(cf.style.bgColor, 'FEF2F2') : undefined,
          bold: cf.style?.bold,
          italic: cf.style?.italic
        })
        const f1 = cf.value !== undefined ? String(cf.value) : '0'
        const f2 = op === 'between' ? `<formula>${escapeXml(String(cf.value2 ?? f1))}</formula>` : ''
        cfXmlBlocks.push(
          `<conditionalFormatting sqref="${sqref}">` +
            `<cfRule type="cellIs" dxfId="${dxfId}" priority="${priority++}" operator="${op}">` +
            `<formula>${escapeXml(f1)}</formula>${f2}` +
            `</cfRule></conditionalFormatting>`
        )
        return
      }

      if (cf.type === 'containsText' && cf.text) {
        const dxfId = styles.registerDxf({
          fontColorArgb: cf.style?.fontColor ? toArgb(cf.style.fontColor, '1E293B') : undefined,
          bgColorArgb: cf.style?.bgColor ? toArgb(cf.style.bgColor, 'FEF3C7') : undefined,
          bold: cf.style?.bold,
          italic: cf.style?.italic
        })
        const escapedText = cf.text.replace(/"/g, '""')
        const topLeft = sqref.split(':')[0]
        const safeTopLeft = CELL_REF_RE.test(topLeft) ? topLeft : 'A1'
        cfXmlBlocks.push(
          `<conditionalFormatting sqref="${sqref}">` +
            `<cfRule type="containsText" dxfId="${dxfId}" priority="${priority++}" operator="containsText" text="${escapeXml(cf.text)}">` +
            `<formula>NOT(ISERROR(SEARCH("${escapeXml(escapedText)}",${safeTopLeft})))</formula>` +
            `</cfRule></conditionalFormatting>`
        )
        return
      }

      if (cf.type === 'colorScale') {
        const minC = toArgb(cf.minColor || '#FCA5A5', 'FCA5A5')
        const maxC = toArgb(cf.maxColor || '#86EFAC', '86EFAC')
        const midCfvo = cf.midColor ? `<cfvo type="percentile" val="50"/>` : ''
        const midCol = cf.midColor ? `<color rgb="${toArgb(cf.midColor, 'FEF08A')}"/>` : ''
        cfXmlBlocks.push(
          `<conditionalFormatting sqref="${sqref}">` +
            `<cfRule type="colorScale" priority="${priority++}">` +
            `<colorScale><cfvo type="min"/>${midCfvo}<cfvo type="max"/><color rgb="${minC}"/>${midCol}<color rgb="${maxC}"/></colorScale>` +
            `</cfRule></conditionalFormatting>`
        )
        return
      }

      if (cf.type === 'dataBar') {
        const barColor = toArgb(cf.color || theme.accentHex, '059669')
        cfXmlBlocks.push(
          `<conditionalFormatting sqref="${sqref}">` +
            `<cfRule type="dataBar" priority="${priority++}">` +
            `<dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="${barColor}"/></dataBar>` +
            `</cfRule></conditionalFormatting>`
        )
      }
    })

    // 8. Build worksheet XML in strict ECMA-376 CT_Worksheet order
    const tabColorXml = sheet.tabColor
      ? `<tabColor rgb="${toArgb(sheet.tabColor, theme.accentHex)}"/>`
      : ''
    const sheetPrXml = tabColorXml ? `<sheetPr>${tabColorXml}<pageSetUpPr fitToPage="1"/></sheetPr>` : `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>`

    const showGridLines = sheet.showGridLines !== false ? '1' : '0'
    const freezeHeader = sheet.freezeHeader !== false
    const freezeXml = freezeHeader
      ? `<pane ySplit="${headerRowNum}" topLeftCell="A${headerRowNum + 1}" activePane="bottomLeft" state="frozen"/>`
      : ''
    const sheetViewsXml = `<sheetViews><sheetView workbookViewId="0" showGridLines="${showGridLines}">${freezeXml}</sheetView></sheetViews>`
    const sheetFormatPrXml = `<sheetFormatPr defaultRowHeight="${Math.max(18, Math.round(theme.bodyFontSize * 1.6))}"/>`
    const colsXml =
      `<cols>` +
      colWidths.map((w, cIdx) => `<col min="${cIdx + 1}" max="${cIdx + 1}" width="${w}" customWidth="1"/>`).join('') +
      `</cols>`
    const sheetDataXml = `<sheetData>${rowXmls.join('')}</sheetData>`
    const autoFilterXml =
      sheet.autoFilter !== false && safeRows.length > 0
        ? `<autoFilter ref="A${headerRowNum}:${lastColLetter}${dataEndRow}"/>`
        : ''
    const mergeCellsXml =
      merges.length > 0
        ? `<mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
        : ''
    const pageMarginsXml = `<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>`
    const orientation = sheet.orientation === 'portrait' ? 'portrait' : 'landscape'
    const pageSetupXml = `<pageSetup orientation="${orientation}" fitToWidth="1" fitToHeight="0"/>`

    files[`xl/worksheets/sheet${sIdx + 1}.xml`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        sheetPrXml +
        sheetViewsXml +
        sheetFormatPrXml +
        colsXml +
        sheetDataXml +
        autoFilterXml +
        mergeCellsXml +
        cfXmlBlocks.join('') +
        pageMarginsXml +
        pageSetupXml +
        `</worksheet>`
    )

    previewModels.push({
      name: sheetNames[sIdx],
      title: bannerTitle || undefined,
      subtitle: bannerSubtitle || undefined,
      titleBg: theme.primaryHex,
      titleFg: theme.headerInkHex,
      accentHex: theme.accentHex,
      surfaceHex: theme.surfaceHex,
      borderHex: theme.borderHex,
      textMutedHex: theme.textMutedHex,
      bodyFont: theme.bodyFont,
      headingFont: theme.headingFont,
      kpiCards: previewKpis,
      headerRow: previewHeaderRow,
      bodyRows: previewBodyRows,
      summaryRows: previewSummaryRows,
      colWidths
    })
  })

  files['[Content_Types].xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
      sheetNames
        .map(
          (_, i) =>
            `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
        )
        .join('') +
      `</Types>`
  )

  files['_rels/.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
      `</Relationships>`
  )

  files['xl/workbook.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<sheets>` +
      sheetNames
        .map((name, i) => `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
        .join('') +
      `</sheets>` +
      `<calcPr fullCalcOnLoad="1"/>` +
      `</workbook>`
  )

  files['xl/_rels/workbook.xml.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      sheetNames
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
        )
        .join('') +
      `<Relationship Id="rId${sheetNames.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      `</Relationships>`
  )

  files['xl/styles.xml'] = strToU8(styles.buildXml())

  const previewSvgs = previewModels
    .slice(0, 6)
    .map((model, idx) => buildSheetPreviewSvg(model, sheetNames, idx))

  const qaReport: VisualQAReport = {
    passed: blockedFormulaCount === 0 && !issues.some((i) => i.severity === 'error'),
    checkedAt: Date.now(),
    pagesOrSlidesChecked: sheetNames.length,
    issues,
    repairsApplied
  }

  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    previewSvgs,
    qaReport
  }
}

export function renderXlsxWorkbookWithReport(opts: XlsxWorkbookInput): XlsxRenderResult {
  return buildWorkbookInternal(opts)
}

export function renderXlsxWorkbook(opts: XlsxWorkbookInput): Buffer {
  return buildWorkbookInternal(opts).buffer
}
