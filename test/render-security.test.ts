import { describe, it, expect } from 'vitest'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { BrandKit, DesignTokens, HostBridge } from '../src/core/types.ts'
import {
  createBoundedUnzipFilter,
  DEFAULT_BRAND_KIT_UNZIP_LIMITS,
  DEFAULT_DESIGN_TOKENS,
  MAX_BRAND_LOGO_BYTES,
  MAX_BRAND_LOGO_DATA_URL_CHARS,
  normalizeSafeColor,
  parseImageDataUrl,
  safeFontName,
  sanitizeDesignTokens,
  sanitizeImageDataUrl,
  sanitizeLogoDataUrl
} from '../src/core/util/token-safety.ts'
import {
  extractBrandKitFromDocument,
  saveBrandKit
} from '../src/core/templates/brand-kit.ts'
import { templateRegistry } from '../src/core/templates/template-registry.ts'
import { buildDocumentHtml } from '../src/core/engines/html-pdf-engine.ts'
import { renderDocxAndPdf } from '../src/core/engines/docx-pdf-engine.ts'
import { renderPptxAndPdf } from '../src/core/engines/pptx-engine.ts'
import { renderSceneSvg } from '../src/core/engines/video-engine.ts'
import {
  exportFlashcardsCsvAndAnki,
  renderMindMapOrTimelineSvg,
  renderXlsxWorkbook
} from '../src/core/engines/study-data-engines.ts'
import { buildTemplatePreviewPages } from '../src/ui/shared/template-preview-svg.ts'

const EVIL_MARKER = 'EVIL_TOKEN_MARKER'
const BAD_COLOR = `#123456; } body { background: url(javascript:alert(1)) } /*${EVIL_MARKER}*/`
const BAD_COLOR_ATTR = `red"/><script>alert('${EVIL_MARKER}')</script><rect fill="`
const BAD_FONT = `Inter"; } </style><script>alert('${EVIL_MARKER}')</script><style>`
const BAD_IMAGE_DATA_URL = `data:image/png;base64,AAAA" onerror="alert('${EVIL_MARKER}')`

const samplePng =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function mixedTokens(): DesignTokens {
  const base = templateRegistry.getDefaultForTool('pptx').designTokens
  return {
    ...base,
    primary: '#123456',
    secondary: BAD_COLOR,
    accent: BAD_COLOR_ATTR,
    surface: BAD_COLOR,
    surfaceAlt: BAD_COLOR_ATTR,
    textPrimary: BAD_COLOR,
    textMuted: BAD_COLOR_ATTR,
    border: BAD_COLOR,
    headingFont: BAD_FONT,
    bodyFont: BAD_FONT,
    monoFont: BAD_FONT
  }
}

function makeBrandKit(overrides: Partial<BrandKit> = {}): BrandKit {
  return {
    id: 'brand-test',
    projectId: 'project-test',
    name: 'Brand',
    institutionName: 'Institution',
    primaryColor: '',
    secondaryColor: '',
    accentColor: '',
    headingFont: '',
    bodyFont: '',
    updatedAt: 0,
    ...overrides
  }
}

function makeBridge(onUpsert?: (collection: string, record: Record<string, unknown>) => void): HostBridge {
  return {
    storage: { get: async () => null, set: async () => {}, delete: async () => {}, listKeys: async () => [] },
    collections: {
      insert: async () => ({ id: 1 }),
      list: async () => [],
      count: async () => ({ count: 0 }),
      search: async () => [],
      remove: async () => ({ ok: true }),
      clear: async () => ({ removed: 0 }),
      upsert: async (collection, record) => {
        onUpsert?.(collection, record)
        return { id: 1, updated: false }
      },
      upsertMany: async () => ({ upserted: 0 })
    },
    sessionFiles: {
      write: async (p) => ({ ok: true, path: p }),
      read: async () => ({ bytes: new Uint8Array(), text: '' }),
      list: async () => [],
      remove: async () => ({ ok: true })
    },
    log() {},
    sendEvent() {},
    sendStructuredResponse() {}
  }
}

function expectNoInjection(markup: string, label: string) {
  expect(markup, `${label}: raw <script> reached output`).not.toMatch(/<script\b/i)
  expect(markup, `${label}: javascript: URL reached output`).not.toContain('javascript:')
  expect(markup, `${label}: event handler reached output`).not.toMatch(/\bon(?:error|load|click)\s*=/i)
  expect(markup, `${label}: rejected token marker reached output`).not.toContain(EVIL_MARKER)
}

describe('Core render security (TD-02, TD-05, TD-47)', () => {
  describe('design token boundary validation (TD-02)', () => {
    it('accepts strict hex and allowlisted named colors, and safe font names', () => {
      expect(normalizeSafeColor('#abc')).toBe('#abc')
      expect(normalizeSafeColor('#A1B2C3')).toBe('#A1B2C3')
      expect(normalizeSafeColor('#11223344')).toBe('#11223344')
      expect(normalizeSafeColor('navy')).toBe('#000080')
      expect(normalizeSafeColor('IndianRed')).toBe('') // not in allowlist
      expect(normalizeSafeColor(BAD_COLOR)).toBe('')
      expect(normalizeSafeColor(BAD_COLOR_ATTR)).toBe('')
      expect(normalizeSafeColor('rgb(0,0,0)')).toBe('')
      expect(normalizeSafeColor('url(javascript:alert(1))')).toBe('')

      expect(safeFontName('Times New Roman')).toBe('Times New Roman')
      expect(safeFontName('JetBrains Mono')).toBe('JetBrains Mono')
      expect(safeFontName('Liberation Serif')).toBe('Liberation Serif')
      expect(safeFontName(BAD_FONT)).toBe('')
      expect(safeFontName('Inter, serif')).toBe('')
    })

    it('sanitizes design tokens and falls back to safe defaults for malicious values', () => {
      const safe = sanitizeDesignTokens(mixedTokens())
      expect(safe.primary).toBe('#123456')
      expect(safe.accent).toBe(DEFAULT_DESIGN_TOKENS.accent)
      expect(safe.surface).toBe(DEFAULT_DESIGN_TOKENS.surface)
      expect(safe.textPrimary).toBe(DEFAULT_DESIGN_TOKENS.textPrimary)
      expect(safe.headingFont).toBe(DEFAULT_DESIGN_TOKENS.headingFont)
      expect(safe.bodyFont).toBe(DEFAULT_DESIGN_TOKENS.bodyFont)
      expect(JSON.stringify(safe)).not.toContain(EVIL_MARKER)
    })

    it('validates brand kits on save and strips malicious tokens and logos', async () => {
      let stored: Record<string, unknown> | null = null
      const bridge = makeBridge((collection, record) => {
        expect(collection).toBe('brand_kits')
        stored = record
      })
      const oversizedLogo = `data:image/png;base64,${'A'.repeat(MAX_BRAND_LOGO_DATA_URL_CHARS)}`
      const saved = await saveBrandKit(
        bridge,
        makeBrandKit({
          primaryColor: '#123456',
          secondaryColor: BAD_COLOR,
          accentColor: 'navy',
          headingFont: BAD_FONT,
          bodyFont: 'Liberation Serif',
          logoDataUrl: BAD_IMAGE_DATA_URL,
          headerLogoDataUrl: oversizedLogo
        })
      )
      expect(saved.primaryColor).toBe('#123456')
      expect(saved.secondaryColor).toBe('')
      expect(saved.accentColor).toBe('#000080')
      expect(saved.headingFont).toBe('')
      expect(saved.bodyFont).toBe('Liberation Serif')
      expect(saved.logoDataUrl).toBeUndefined()
      expect(saved.headerLogoDataUrl).toBeUndefined()
      expect(JSON.stringify(saved)).not.toContain(EVIL_MARKER)
      expect(stored).toEqual(saved)
    })

    it('validates brand kit tokens and template tokens in applyBrandKit', () => {
      const tpl = templateRegistry.getDefaultForTool('report')
      const malicious = templateRegistry.applyBrandKit(
        tpl,
        makeBrandKit({
          primaryColor: '#123456',
          secondaryColor: BAD_COLOR,
          accentColor: BAD_COLOR_ATTR,
          headingFont: BAD_FONT,
          bodyFont: BAD_FONT
        })
      )
      expect(malicious.primary).toBe('#123456')
      expect(malicious.secondary).toBe(tpl.designTokens.secondary)
      expect(malicious.accent).toBe(tpl.designTokens.accent)
      expect(malicious.headingFont).toBe(tpl.designTokens.headingFont)
      expect(JSON.stringify(malicious)).not.toContain(EVIL_MARKER)

      const valid = templateRegistry.applyBrandKit(
        tpl,
        makeBrandKit({
          primaryColor: 'navy',
          accentColor: '#ABCDEF',
          headingFont: 'Merriweather',
          bodyFont: 'Inter'
        })
      )
      expect(valid.primary).toBe('#000080')
      expect(valid.accent).toBe('#ABCDEF')
      expect(valid.headingFont).toBe('Merriweather')

      const compromisedTemplate = {
        ...tpl,
        designTokens: {
          ...tpl.designTokens,
          primary: BAD_COLOR_ATTR,
          headingFont: BAD_FONT
        }
      }
      const sanitizedTemplateTokens = templateRegistry.applyBrandKit(compromisedTemplate, null)
      expect(sanitizedTemplateTokens.primary).toBe(DEFAULT_DESIGN_TOKENS.primary)
      expect(sanitizedTemplateTokens.headingFont).toBe(DEFAULT_DESIGN_TOKENS.headingFont)
      expect(JSON.stringify(sanitizedTemplateTokens)).not.toContain(EVIL_MARKER)
    })
  })

  describe('token escaping across rendering engines (TD-02)', () => {
    it('escapes HTML/CSS token sinks and rejects malicious logos/attachments', () => {
      const tpl = templateRegistry.getDefaultForTool('report')
      const html = buildDocumentHtml({
        toolId: 'report',
        template: tpl,
        tokens: mixedTokens(),
        blocks: [
          { kind: 'callout', text: 'Objetivos:\nAprender' },
          { kind: 'callout', text: 'Exemplo:\nTeste' }
        ] as any,
        data: {},
        brandKit: makeBrandKit({ headerLogoDataUrl: BAD_IMAGE_DATA_URL }),
        attachments: [{ name: 'evil.png', base64: BAD_IMAGE_DATA_URL }]
      })
      expect(html).toContain('--primary: #123456;')
      expectNoInjection(html, 'html-pdf')
    })

    it('escapes DOCX preview SVG token sinks', async () => {
      const tpl = templateRegistry.getDefaultForTool('resume')
      const res = await renderDocxAndPdf({
        toolId: 'resume',
        template: tpl,
        tokens: mixedTokens(),
        data: {
          fullName: 'Test User',
          headline: 'Developer',
          summary: 'Short summary.',
          experiences: [],
          skills: ['TypeScript']
        }
      })
      expect(res.docxBuffer.subarray(0, 2).toString()).toBe('PK')
      expect(res.pdfBuffer.subarray(0, 4).toString()).toBe('%PDF')
      const svgs = res.previewSvgs.join('\n')
      expect(svgs).toContain('#123456')
      expectNoInjection(svgs, 'docx-pdf')
    }, 90000)

    it('escapes PPTX preview SVG token sinks and validates slide image data URLs', async () => {
      const tpl = templateRegistry.getDefaultForTool('pptx')
      const res = await renderPptxAndPdf({
        tokens: mixedTokens(),
        layoutPreset: 'executive',
        disableRemoteImages: true,
        data: { title: 'Security', slides: [] }
      })
      expect(res.pptxBuffer.subarray(0, 2).toString()).toBe('PK')
      expect(res.pdfBuffer.subarray(0, 4).toString()).toBe('%PDF')
      const svgs = res.previewSvgs.join('\n')
      expect(svgs).toContain('#123456')
      expectNoInjection(svgs, 'pptx')

      // Image data URLs are anchored, charset-checked, and reject attribute breakouts.
      expect(sanitizeImageDataUrl(BAD_IMAGE_DATA_URL)).toBe('')
      expect(parseImageDataUrl(BAD_IMAGE_DATA_URL)).toBeNull()
      expect(parseImageDataUrl('data:image/svg+xml;base64,AAAA')).toBeNull()
      expect(parseImageDataUrl(`${samplePng}"><script>`)).toBeNull()
      expect(parseImageDataUrl(samplePng)).not.toBeNull()
    })

    it('escapes video SVG token sinks and rejects malicious scene images', () => {
      const svg = renderSceneSvg({
        scene: {
          id: 's1',
          component: 'TitleHeroScene',
          heading: 'Security',
          narration: 'Checking tokens.'
        },
        tokens: mixedTokens(),
        aspectRatio: '16:9',
        sceneIndex: 0,
        totalScenes: 1
      })
      expect(svg).toContain('fill="#123456"')
      expectNoInjection(svg, 'video')

      const badImageSvg = renderSceneSvg({
        scene: {
          id: 's2',
          component: 'TitleHeroScene',
          heading: 'Security',
          narration: 'Checking image.',
          imageDataUrl: BAD_IMAGE_DATA_URL
        },
        tokens: mixedTokens(),
        aspectRatio: '16:9',
        sceneIndex: 0,
        totalScenes: 1
      })
      expect(badImageSvg).not.toContain('onerror')
      expect(badImageSvg).not.toContain(EVIL_MARKER)
    })

    it('escapes study-data SVG/XLSX token sinks', () => {
      const mm = renderMindMapOrTimelineSvg({
        rootLabel: 'Root',
        mode: 'mindmap',
        nodes: [
          { id: 'n1', label: 'One' },
          { id: 'n2', label: 'Two' }
        ],
        tokens: mixedTokens()
      })
      expect(mm.svg).toContain('fill="#123456"')
      expectNoInjection(mm.svg, 'study-data svg')

      const xlsx = renderXlsxWorkbook({
        sheets: [{ name: 'Sheet', headers: ['A'], rows: [['1']] }],
        tokens: mixedTokens()
      })
      const files = unzipSync(new Uint8Array(xlsx))
      const stylesXml = strFromU8(files['xl/styles.xml'])
      expect(stylesXml).toContain('FF123456')
      expect(stylesXml).toContain('name val="Inter"')
      expectNoInjection(stylesXml, 'study-data xlsx')
    })

    it('escapes local template preview SVG token and brand-kit sinks', () => {
      const tpl = templateRegistry.getDefaultForTool('pptx')
      const preview = buildTemplatePreviewPages(
        tpl,
        'pptx',
        {
          primaryColor: '#123456',
          secondaryColor: BAD_COLOR,
          accentColor: BAD_COLOR_ATTR,
          headingFont: BAD_FONT,
          bodyFont: BAD_FONT,
          institutionName: '<script>alert(1)</script>'
        },
        true
      )
      const markup = preview.pages.map((p) => p.svg).join('\n')
      expect(preview.pages[0].svg).toContain('#123456')
      expectNoInjection(markup, 'template preview brand kit')

      const compromisedTemplate = {
        ...tpl,
        designTokens: {
          ...tpl.designTokens,
          primary: '#123456',
          accent: BAD_COLOR_ATTR,
          headingFont: BAD_FONT,
          bodyFont: BAD_FONT
        }
      }
      const preview2 = buildTemplatePreviewPages(compromisedTemplate, 'pptx')
      const markup2 = preview2.pages.map((p) => p.svg).join('\n')
      expect(preview2.pages[0].svg).toContain('#123456')
      expectNoInjection(markup2, 'template preview tokens')
    })
  })

  describe('bounded archive extraction and base64 caps (TD-05)', () => {
    it('bounds compressed bytes, entry count, per-entry and total inflated size', () => {
      const limits = {
        maxEntries: 2,
        maxCompressedBytes: 100,
        maxEntryBytes: 10,
        maxTotalInflatedBytes: 15
      }
      const bounded = createBoundedUnzipFilter(limits)
      expect(() => bounded.assertCompressedSize(101)).toThrow(/compressed size/i)
      expect(() => bounded.filter({ name: 'big', size: 1, originalSize: 11, compression: 8 })).toThrow(
        /inflated size/i
      )
      const countFilter = createBoundedUnzipFilter(limits)
      countFilter.filter({ name: 'a', size: 1, originalSize: 5, compression: 8 })
      countFilter.filter({ name: 'b', size: 1, originalSize: 5, compression: 8 })
      expect(() =>
        countFilter.filter({ name: 'c', size: 1, originalSize: 1, compression: 8 })
      ).toThrow(/entry count/i)

      const totalFilter = createBoundedUnzipFilter(limits)
      totalFilter.filter({ name: 'a', size: 1, originalSize: 8, compression: 8 })
      expect(() =>
        totalFilter.filter({ name: 'b', size: 1, originalSize: 8, compression: 8 })
      ).toThrow(/total inflated size/i)
    })

    it('rejects oversized archive entries in brand-kit DOCX extraction', async () => {
      const oversized = new Uint8Array(DEFAULT_BRAND_KIT_UNZIP_LIMITS.maxEntryBytes + 1)
      const zip = zipSync({ 'evil.bin': oversized }, { level: 1 })
      await expect(
        extractBrandKitFromDocument({
          projectId: 'project-test',
          fileName: 'letterhead.docx',
          buffer: Buffer.from(zip)
        })
      ).rejects.toThrow(/inflated size|entry/i)
    })

    it('extracts a normal small DOCX brand kit within limits', async () => {
      const zip = zipSync({
        'word/document.xml': strToU8(
          '<w:document><w:body><w:p><w:r><w:t>Acme University</w:t></w:r></w:p></w:body></w:document>'
        )
      })
      const res = await extractBrandKitFromDocument({
        projectId: 'project-test',
        fileName: 'letterhead.docx',
        buffer: Buffer.from(zip)
      })
      expect(res.brandKit.institutionName).toBe('Acme University')
    })

    it('caps logo byte size and rejects oversized or malformed logo data URLs', async () => {
      const tooBig = Buffer.alloc(MAX_BRAND_LOGO_BYTES + 1, 0)
      const res = await extractBrandKitFromDocument({
        projectId: 'project-test',
        fileName: 'logo.png',
        buffer: tooBig
      })
      expect(res.brandKit.logoDataUrl).toBeUndefined()
      expect(res.brandKit.headerLogoDataUrl).toBeUndefined()

      const oversizedDataUrl = `data:image/png;base64,${'A'.repeat(MAX_BRAND_LOGO_DATA_URL_CHARS)}`
      expect(sanitizeLogoDataUrl(oversizedDataUrl)).toBe('')
      expect(sanitizeLogoDataUrl(BAD_IMAGE_DATA_URL)).toBe('')
      expect(sanitizeLogoDataUrl(samplePng)).toBe(samplePng)
    })
  })

  describe('CSV/TSV formula injection neutralization (TD-47)', () => {
    it('prefixes dangerous leading characters in CSV and Anki TSV cells', () => {
      const exported = exportFlashcardsCsvAndAnki({
        deckTitle: 'Security',
        cards: [
          {
            front: '=1+1',
            back: '+2+2',
            explanation: '-3+3',
            citationLocator: '@SUM(A1:A2)'
          },
          {
            front: '\t=HYPERLINK("http://example.invalid")',
            back: '\r=cmd|\' /C calc\'!A0',
            explanation: 'Normal explanation',
            citationLocator: 'p. 1'
          },
          {
            front: 'Qual a economia?',
            back: '28%',
            explanation: 'Normal explanation',
            citationLocator: 'p. 2'
          }
        ]
      })

      expect(exported.csvText).toContain('"\'=1+1"')
      expect(exported.csvText).toContain('"\'+2+2"')
      expect(exported.csvText).toContain('"\'-3+3"')
      expect(exported.csvText).toContain('"\'@SUM(A1:A2)"')
      expect(exported.csvText).toContain('"\'\t=HYPERLINK(""http://example.invalid"")"')
      expect(exported.csvText).toContain('"\'\r=cmd|\' /C calc\'!A0"')
      expect(exported.csvText).not.toContain('"=1+1"')
      expect(exported.csvText).not.toContain('"+2+2"')

      const ankiRows = exported.ankiTsvText.split('\n')
      expect(ankiRows).toHaveLength(3)
      for (const row of ankiRows.slice(0, 2)) {
        const [frontCell, answerCell] = row.split('\t')
        expect(frontCell.startsWith("'")).toBe(true)
        expect(answerCell.startsWith("'")).toBe(true)
      }
      expect(ankiRows[0]).toBe("'=1+1\t'+2+2 ('@SUM(A1:A2))")
      expect(ankiRows[2]).toBe('Qual a economia?\t28% (p. 2)')
    })
  })
})
