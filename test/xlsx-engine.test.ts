import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  renderXlsxWorkbook,
  renderXlsxWorkbookWithReport,
  toArgb
} from '../src/core/engines/study-data-engines.ts'
import { templateRegistry } from '../src/core/templates/template-registry.ts'
import { contrastRatio } from '../src/core/qa/visual-qa.ts'
import { buildRefinePrompt, buildSlotFillPrompt } from '../src/core/llm/prompts/v1/index.ts'

function extractTagOrder(xml: string, parentTag: string): string[] {
  const m = xml.match(new RegExp(`<${parentTag}[^>]*>([\\s\\S]*)</${parentTag}>`))
  if (!m) return []
  const inner = m[1]
  const tags: string[] = []
  let depth = 0
  let i = 0
  while (i < inner.length) {
    if (inner[i] !== '<') {
      i++
      continue
    }
    const end = inner.indexOf('>', i)
    if (end === -1) break
    const token = inner.slice(i + 1, end).trim()
    i = end + 1
    if (token.startsWith('?') || token.startsWith('!')) continue
    if (token.startsWith('/')) {
      depth = Math.max(0, depth - 1)
      continue
    }
    const selfClosing = token.endsWith('/')
    const name = token.replace(/\/$/, '').split(/\s+/)[0]
    if (depth === 0) tags.push(name)
    if (!selfClosing) depth++
  }
  return tags
}

function assertMonotonicOrder(actual: string[], schemaOrder: string[], label: string) {
  let lastIdx = -1
  for (const tag of actual) {
    const idx = schemaOrder.indexOf(tag)
    expect(idx, `${label}: unexpected tag <${tag}>`).toBeGreaterThanOrEqual(0)
    expect(idx, `${label}: tag <${tag}> out of ECMA-376 order`).toBeGreaterThanOrEqual(lastIdx)
    lastIdx = idx
  }
}

const STYLESHEET_ORDER = [
  'numFmts',
  'fonts',
  'fills',
  'borders',
  'cellStyleXfs',
  'cellXfs',
  'cellStyles',
  'dxfs'
]

const WORKSHEET_ORDER = [
  'sheetPr',
  'dimension',
  'sheetViews',
  'sheetFormatPr',
  'cols',
  'sheetData',
  'sheetCalcPr',
  'sheetProtection',
  'autoFilter',
  'sortState',
  'mergeCells',
  'conditionalFormatting',
  'dataValidations',
  'pageMargins',
  'pageSetup'
]

describe('xlsx-engine', () => {
  it('expands 3-, 4-, 6-, and 8-digit hex and CSS named colors in toArgb', () => {
    expect(toArgb('#abc', '000000')).toBe('FFAABBCC')
    expect(toArgb('#abcd', '000000')).toBe('DDAABBCC')
    expect(toArgb('#1e293b', '000000')).toBe('FF1E293B')
    expect(toArgb('#11223380', '000000')).toBe('80112233')
    expect(toArgb('red', '000000')).toBe('FFFF0000')
    expect(toArgb('not-a-color', '065F46')).toBe('FF065F46')
  })

  it('writes custom font sizes, colors, fills, number formats, KPI cards, and title banner in strict ECMA-376 order', () => {
    const result = renderXlsxWorkbookWithReport({
      workbookTitle: 'Fluxo de Caixa Mensal',
      subtitle: 'Atualizado automaticamente com cores condicionais',
      themeOverrides: {
        primary: '#0F2942',
        accent: '#059669',
        titleFontSize: 18,
        headerFontSize: 12,
        bodyFontSize: 10
      },
      sheets: [
        {
          name: 'Lançamentos',
          tabColor: '#059669',
          kpiCards: [
            { label: 'Saldo em caixa', value: -37, numFmt: 'currency_brl', accentColor: '#DC2626' },
            { label: 'Resultado previsto', value: 1250.5, numFmt: 'currency_brl', accentColor: '#059669' }
          ],
          headers: ['Descrição', 'Categoria', 'Valor', 'Saldo'],
          columns: [
            { width: 28, align: 'left' },
            { width: 16, align: 'center' },
            { width: 16, numFmt: 'currency_brl', signColors: true },
            { width: 16, numFmt: 'currency_brl', signColors: true }
          ],
          rows: [
            ['Salário', 'Receita', 5000, '=C7'],
            ['Aluguel', 'Fixo', -3200, { formula: 'D7+C8', value: 1800, style: { bold: true } }],
            ['Cartão', 'Variável', -1837, { formula: 'D8+C9', value: -37 }]
          ],
          summaryRows: [
            {
              label: 'Saldo em caixa',
              labelCol: 1,
              aggregates: { '2': 'SUM' },
              cells: { '3': { formula: 'D9', value: -37, numFmt: 'currency_brl' } }
            },
            {
              label: 'Média por lançamento',
              labelCol: 1,
              aggregates: { '2': 'AVERAGE' }
            }
          ],
          conditionalFormats: [
            { type: 'colorScale', column: 2, minColor: '#FCA5A5', midColor: '#FEF08A', maxColor: '#86EFAC' },
            { type: 'dataBar', column: 3, color: '#059669' },
            { type: 'containsText', range: 'B7:B9', text: 'Receita', style: { fontColor: '#15803D', bgColor: '#DCFCE7', bold: true } }
          ]
        }
      ],
      locale: 'pt-BR'
    })

    const files = unzipSync(new Uint8Array(result.buffer))
    const stylesXml = strFromU8(files['xl/styles.xml'])
    const sheetXml = strFromU8(files['xl/worksheets/sheet1.xml'])
    const workbookXml = strFromU8(files['xl/workbook.xml'])

    // Strict ECMA-376 element order
    assertMonotonicOrder(extractTagOrder(stylesXml, 'styleSheet'), STYLESHEET_ORDER, 'styleSheet')
    assertMonotonicOrder(extractTagOrder(sheetXml, 'worksheet'), WORKSHEET_ORDER, 'worksheet')

    // Title banner & subtitle rendered and merged
    expect(sheetXml).toContain('Fluxo de Caixa Mensal')
    expect(sheetXml).toContain('Atualizado automaticamente com cores condicionais')
    expect(sheetXml).toContain('<mergeCell ref="A1:D1"/>')
    expect(sheetXml).toContain('<mergeCell ref="A2:D2"/>')

    // Real font sizes (not locked to 11)
    expect(stylesXml).toContain('<sz val="18"/>')
    expect(stylesXml).toContain('<sz val="12"/>')
    expect(stylesXml).toContain('<sz val="10"/>')

    // Real custom number format (BRL currency)
    expect(stylesXml).toContain('numFmtId="164"')
    expect(stylesXml).toContain('R$')

    // Real formulas + cached values
    expect(sheetXml).toContain('<f>C7</f>')
    expect(sheetXml).toContain('<f>D7+C8</f><v>1800</v>')
    expect(sheetXml).toContain('<f>SUM(C7:C9)</f><v>-37</v>')
    expect(sheetXml).toContain('<f>AVERAGE(C7:C9)</f>')
    expect(workbookXml).toContain('<calcPr fullCalcOnLoad="1"/>')

    // Real conditional formatting + dxfs
    expect(stylesXml).toContain('<dxfs ')
    expect(sheetXml).toContain('<conditionalFormatting ')
    expect(sheetXml).toContain('operator="lessThan"')
    expect(sheetXml).toContain('operator="greaterThan"')
    expect(sheetXml).toContain('<colorScale>')
    expect(sheetXml).toContain('<dataBar>')
    expect(sheetXml).toContain('type="containsText"')

    // Real tabColor & autoFilter stopping before summary rows
    expect(sheetXml).toContain('<tabColor rgb="FF059669"/>')
    expect(sheetXml).toContain('<autoFilter ref="A6:D9"/>')

    // Real data-driven SVG preview
    expect(result.previewSvgs).toHaveLength(1)
    expect(result.previewSvgs[0]).toContain('<svg')
    expect(result.previewSvgs[0]).toContain('Fluxo de Caixa Mensal')
    expect(result.previewSvgs[0]).toContain('Saldo em caixa')
    expect(result.qaReport.passed).toBe(true)
  })

  it('renders dark templates with readable contrast (no white-on-white headers or body text)', () => {
    const darkIds = ['xlsx-midnight-slate', 'xlsx-carbon-emerald']
    for (const id of darkIds) {
      const tpl = templateRegistry.getById(id)
      expect(tpl, `missing template ${id}`).toBeDefined()
      const res = renderXlsxWorkbookWithReport({
        workbookTitle: 'Relatório Técnico',
        sheets: [
          {
            name: 'Métricas',
            headers: ['Serviço', 'Latência'],
            rows: [['API', 42]]
          }
        ],
        tokens: tpl!.designTokens
      })
      const files = unzipSync(new Uint8Array(res.buffer))
      const stylesXml = strFromU8(files['xl/styles.xml'])

      // Header fill is light (#FFFFFF or #FAFAFA), so header ink must be dark (#0F172A), NOT white
      expect(stylesXml).toContain('rgb="FF0F172A"')
      // Body surface fill (#0B0F17 / #111315) must be emitted explicitly in fills
      const expectedSurface = toArgb(tpl!.designTokens.surface, '000000')
      expect(stylesXml).toContain(`fgColor rgb="${expectedSurface}"`)
      expect(contrastRatio('#0F172A', tpl!.designTokens.primary)).toBeGreaterThanOrEqual(4.5)
      expect(res.qaReport.passed).toBe(true)
    }
  })

  it('sanitizes invalid/duplicate sheet names, strips XML controls, preserves spaces, and blocks dangerous formulas', () => {
    const res = renderXlsxWorkbookWithReport({
      sheets: [
        {
          name: 'Vendas:Q1/2026*[Resumo]? muito longo demais',
          headers: ['Nota', 'Tentativa'],
          rows: [
            ['  com espaços\u0000\u0007  ', '=CMD|" /C calc"!A0'],
            ['ok', '=WEBSERVICE("http://evil.example")']
          ]
        },
        {
          name: 'Vendas:Q1/2026*[Resumo]? muito longo demais',
          headers: ['Col'],
          rows: [[1]]
        }
      ]
    })

    const files = unzipSync(new Uint8Array(res.buffer))
    const wbXml = strFromU8(files['xl/workbook.xml'])
    const sheet1Xml = strFromU8(files['xl/worksheets/sheet1.xml'])

    const sheetNames = [...wbXml.matchAll(/name="([^"]+)"/g)].map((m) => m[1])
    expect(sheetNames).toHaveLength(2)
    expect(sheetNames[0]).not.toMatch(/[:\\/?*\[\]]/)
    expect(sheetNames[0].length).toBeLessThanOrEqual(31)
    expect(sheetNames[1].length).toBeLessThanOrEqual(31)
    expect(sheetNames[0]).not.toBe(sheetNames[1])

    // Control chars removed & spaces preserved
    expect(sheet1Xml).not.toContain('\u0000')
    expect(sheet1Xml).not.toContain('\u0007')
    expect(sheet1Xml).toContain('xml:space="preserve"')

    // Dangerous formulas blocked and reported in QA
    expect(sheet1Xml).not.toContain('<f>CMD')
    expect(sheet1Xml).not.toContain('<f>WEBSERVICE')
    expect(res.qaReport.passed).toBe(false)
    expect(res.qaReport.issues.length).toBeGreaterThanOrEqual(2)
  })

  it('keeps backwards compatibility with legacy summaryFormulaRow while skipping non-additive columns', () => {
    const buf = renderXlsxWorkbook({
      sheets: [
        {
          name: 'Vendas',
          headers: ['Produto', 'ID', 'Ano', 'Margem %', 'Receita'],
          rows: [
            ['A', 1, 2026, 0.2, 100],
            ['B', 2, 2026, 0.3, 250]
          ],
          summaryFormulaRow: true
        }
      ]
    })
    const files = unzipSync(new Uint8Array(buf))
    const sheetXml = strFromU8(files['xl/worksheets/sheet1.xml'])

    // Only Receita (column E) should be summed, NOT ID (B), Ano (C), or Margem % (D)
    expect(sheetXml).toContain('<f>SUM(E2:E3)</f><v>350</v>')
    expect(sheetXml).not.toContain('SUM(B2:B3)')
    expect(sheetXml).not.toContain('SUM(C2:C3)')
    expect(sheetXml).not.toContain('SUM(D2:D3)')
  })

  it('includes styling, conditional formatting, and honest limits in xlsx prompts', () => {
    const slotPrompt = buildSlotFillPrompt({
      toolId: 'xlsx',
      templateName: 'Planilha Analítica',
      styleGuide: 'Guide',
      slots: templateRegistry.getDefaultForTool('xlsx').slots,
      contextBlocks: '',
      instructions: 'Fluxo de caixa com cores condicionais'
    })
    expect(slotPrompt).toContain('signColors')
    expect(slotPrompt).toContain('conditionalFormats')
    expect(slotPrompt).toContain('themeOverrides')
    expect(slotPrompt).toContain('summaryRows')
    expect(slotPrompt).toContain('NOT supported')

    const refinePrompt = buildRefinePrompt({
      currentJson: '{}',
      instruction: 'Pinte negativos de vermelho automaticamente',
      contextBlocks: '',
      toolId: 'xlsx',
      slots: templateRegistry.getDefaultForTool('xlsx').slots
    })
    expect(refinePrompt).toContain('signColors')
    expect(refinePrompt).toContain('conditionalFormats')
    expect(refinePrompt).toContain('Supported schema fields for "xlsx"')
  })
})
