import { describe, it, expect } from 'vitest'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { extractText as extractPdfText } from 'unpdf'
import { StudioOrchestrator } from '../src/core/studio-orchestrator.ts'
import { RagEngine } from '../src/core/rag/rag-engine.ts'
import {
  analyzeLetterheadFile,
  boundedUnzipSync,
  decodeBase64WithLimit,
  fillDocxLetterhead,
  fillPdfLetterhead
} from '../src/core/engines/letterhead-engine.ts'
import {
  buildSilenceWav,
  pruneTtsCache,
  renderPodcastArtifact,
  TTS_CACHE_MAX_ENTRIES_PER_PROJECT,
  TTS_CACHE_TTL_MS
} from '../src/core/engines/podcast-engine.ts'
import type { HostBridge } from '../src/core/types.ts'

function createFakeBridge() {
  const tables = new Map<string, any[]>()
  const kv = new Map<string, any>()
  const files = new Map<string, Uint8Array>()
  let nextRowId = 1
  let failNextUpsertCollection: string | null = null

  const upsert = async (col: string, rec: Record<string, any>) => {
    if (failNextUpsertCollection === col) {
      failNextUpsertCollection = null
      throw new Error(`Injected upsert failure for ${col}`)
    }
    const list = tables.get(col) || []
    const idx = rec.id !== undefined ? list.findIndex((row) => row.id === rec.id) : -1
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...rec, _rowId: list[idx]._rowId }
      tables.set(col, list)
      return { id: list[idx]._rowId, updated: true }
    }
    const rowId = nextRowId++
    list.push({ ...rec, _rowId: rowId })
    tables.set(col, list)
    return { id: rowId, updated: false }
  }

  const filterRows = (col: string, opts: any = {}) => {
    let rows = [...(tables.get(col) || [])]
    if (opts.where) {
      rows = rows.filter((row) => Object.entries(opts.where).every(([key, value]) => row[key] === value))
    }
    return rows
  }

  const collections: HostBridge['collections'] = {
    async insert(col, rec) {
      const rowId = nextRowId++
      const list = tables.get(col) || []
      list.push({ ...rec, _rowId: rowId })
      tables.set(col, list)
      return { id: rowId }
    },
    async list(col, opts: any = {}) {
      let rows = filterRows(col, opts)
      const offset = Number(opts.offset || 0)
      const limit = opts.limit !== undefined ? Number(opts.limit) : rows.length
      rows = rows.slice(offset, offset + limit)
      return rows.map((row) => ({ ...row }))
    },
    async count(col, opts: any = {}) {
      return { count: filterRows(col, opts).length }
    },
    async search(col, query, opts: any = {}) {
      const tokens = String(query || '')
        .toLowerCase()
        .split(/\s+/)
        .filter((token) => token.length >= 2)
      const rows = filterRows(col, opts).filter((row) => {
        const haystack = String(row.text || '').toLowerCase()
        return tokens.length === 0 || tokens.some((token) => haystack.includes(token))
      })
      return rows.slice(0, opts.limit || 20).map((row) => ({ ...row }))
    },
    async remove(col, idOrFilter) {
      const list = tables.get(col) || []
      let next = list
      if (typeof idOrFilter === 'number') {
        next = list.filter((row) => row._rowId !== idOrFilter)
      } else if (idOrFilter && typeof idOrFilter === 'object') {
        const filter = idOrFilter as Record<string, unknown>
        next = list.filter((row) => !Object.entries(filter).every(([key, value]) => row[key] === value))
      } else {
        next = list.filter((row) => row._rowId !== idOrFilter)
      }
      tables.set(col, next)
      return { ok: true }
    },
    async clear(col, opts: any = {}) {
      const list = tables.get(col) || []
      if (opts?.where) {
        const where = opts.where as Record<string, unknown>
        const next = list.filter((row) => !Object.entries(where).every(([key, value]) => row[key] === value))
        tables.set(col, next)
        return { removed: list.length - next.length }
      }
      tables.set(col, [])
      return { removed: list.length }
    },
    async upsert(col, rec) {
      return upsert(col, rec)
    },
    async upsertMany(col, recs) {
      for (const rec of recs) await upsert(col, rec)
      return { upserted: recs.length }
    }
  }

  const bridge: HostBridge = {
    storage: {
      async get(k) {
        return kv.get(k) ?? null
      },
      async set(k, v) {
        kv.set(k, v)
      },
      async delete(k) {
        kv.delete(k)
      },
      async listKeys(opts: any = {}) {
        const keys = [...kv.keys()]
        return opts.prefix ? keys.filter((key) => key.startsWith(opts.prefix)) : keys
      }
    },
    collections,
    sessionFiles: {
      async write(path, content) {
        files.set(path, typeof content === 'string' ? strToU8(content) : new Uint8Array(content))
        return { ok: true, path }
      },
      async read(path) {
        const bytes = files.get(path) || new Uint8Array()
        return { bytes, text: strFromU8(bytes) }
      },
      async list(prefix = '') {
        return [...files.keys()].filter((key) => !prefix || key.startsWith(prefix)).sort()
      },
      async remove(path) {
        files.delete(path)
        return { ok: true }
      }
    },
    log() {},
    sendEvent() {},
    sendStructuredResponse() {}
  }

  return {
    bridge,
    tables,
    kv,
    files,
    failNextUpsert(col: string) {
      failNextUpsertCollection = col
    }
  }
}

function createMockLlm(opts: {
  structuredData?: any
  structuredResponder?: (req: any, callIndex: number) => any
  text?: string
} = {}) {
  const calls = { structured: [] as any[], text: [] as any[] }
  const llm = {
    calls,
    async getCapabilities() {
      return {
        provider: 'mock',
        providerName: 'Mock',
        model: 'mock-model',
        isLocal: true,
        contextWindowTokens: 8192,
        maxOutputTokens: 2048,
        visionSupported: false,
        structuredOutputSupported: true,
        streamingSupported: false
      }
    },
    isCompactModel() {
      return false
    },
    recommendedRetrievalConfig() {
      return { topK: 4, maxChunkChars: 1100, useOutlineFirst: false }
    },
    async completeText(req: any) {
      calls.text.push(req)
      return { text: opts.text ?? 'ok', provider: 'mock', model: 'mock-model' }
    },
    async completeStructured(req: any) {
      calls.structured.push(req)
      const data = opts.structuredResponder
        ? await opts.structuredResponder(req, calls.structured.length)
        : opts.structuredData
      return { data, provider: 'mock', model: 'mock-model' }
    },
    async analyzeImage() {
      return { text: '', visionAvailable: false }
    }
  }
  return llm as any
}

function createOrchestrator(bridge: HostBridge, llm: any) {
  return new StudioOrchestrator(bridge, llm, new RagEngine(bridge, { embed: async () => null }))
}

describe('Letterhead engine integrity and bounds (TD-46, TD-05)', () => {
  it('flattens filled PDF AcroForm values into the generated letterhead PDF', async () => {
    const srcPdf = await PDFDocument.create()
    const page = srcPdf.addPage([595.28, 841.89])
    const font = await srcPdf.embedFont(StandardFonts.HelveticaBold)
    page.drawText('TIMBRADO OFICIAL', { x: 60, y: 790, size: 12, font })
    const form = srcPdf.getForm()
    const clienteField = form.createTextField('cliente')
    clienteField.addToPage(page, { x: 60, y: 700, width: 240, height: 24 })
    const protocoloField = form.createTextField('protocolo')
    protocoloField.addToPage(page, { x: 60, y: 660, width: 200, height: 24 })
    const templateBytes = Buffer.from(await srcPdf.save())

    const filled = await fillPdfLetterhead({
      templateBuffer: templateBytes,
      documentTitle: 'Ofício 12/2026',
      fields: [
        { key: 'cliente', value: 'Maria Silva' },
        { key: 'protocolo', value: 'PROTO-2026-77' }
      ],
      paragraphs: ['Solicitamos a análise do processo.']
    })

    const outPdf = await PDFDocument.load(filled.buffer)
    const extracted = await extractPdfText(new Uint8Array(await outPdf.save()), { mergePages: true })
    const text = Array.isArray(extracted.text) ? extracted.text.join('\n') : String(extracted.text || '')
    expect(text).toContain('Maria Silva')
    expect(text).toContain('PROTO-2026-77')
    expect(text).toContain('TIMBRADO OFICIAL')
  })

  it('replaces DOCX placeholders split across runs and reports unfilled placeholders', async () => {
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body>' +
      '<w:p>' +
      '<w:pPr><w:pStyle w:val="{{cliente}}"/></w:pPr>' +
      '<w:r><w:t>Prezado {{cli</w:t></w:r>' +
      '<w:r><w:t>ente}}, da cidade de [CID</w:t></w:r>' +
      '<w:r><w:t>ADE], protocolo ____. Pendência: {{nao_informado}}</w:t></w:r>' +
      '</w:p>' +
      '<w:p><w:r><w:t>Texto adicional ____.</w:t></w:r></w:p>' +
      '<w:sectPr><w:pgMar w:top="1800" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr>' +
      '</w:body></w:document>'
    const templateZip = Buffer.from(
      zipSync({
        'word/document.xml': strToU8(documentXml),
        'word/header1.xml': strToU8('<w:hdr><w:p><w:r><w:t>CABECALHO</w:t></w:r></w:p></w:hdr>')
      })
    )

    const analysis = await analyzeLetterheadFile('timbrado.docx', templateZip)
    expect(analysis.detectedPlaceholders).toContain('cliente')
    expect(analysis.detectedPlaceholders).toContain('CIDADE')
    expect(analysis.detectedPlaceholders).toContain('nao_informado')

    const filled = fillDocxLetterhead({
      templateBuffer: templateZip,
      fields: [
        { key: 'cliente', value: 'Maria Silva' },
        { key: 'cidade', value: 'Recife' },
        { key: 'protocolo', value: '2026-01' },
        { key: 'extra', value: 'Valor Extra' }
      ],
      paragraphs: ['Corpo do ofício.'],
      locale: 'en-US'
    })

    const outFiles = unzipSync(new Uint8Array(filled.buffer))
    const outDocXml = strFromU8(outFiles['word/document.xml'])
    const outRunsText = Array.from(outDocXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi))
      .map((match) => match[1])
      .join('')
    expect(outRunsText).toContain('Prezado Maria Silva, da cidade de Recife, protocolo 2026-01.')
    expect(outRunsText).toContain('Texto adicional Valor Extra.')
    // Attributes must not be modified by placeholder replacement.
    expect(outDocXml).toContain('w:pStyle w:val="{{cliente}}"')
    expect(filled.warnings.join(' ')).toContain('nao_informado')
    expect(strFromU8(outFiles['word/header1.xml'])).toContain('CABECALHO')
  })

  it('computes PDF safe zones from page geometry and counts DOCX page breaks', async () => {
    const portrait = await PDFDocument.create()
    portrait.addPage([595.28, 841.89])
    const portraitAnalysis = await analyzeLetterheadFile(
      'portrait.pdf',
      Buffer.from(await portrait.save())
    )
    const landscape = await PDFDocument.create()
    landscape.addPage([841.89, 595.28])
    const landscapeAnalysis = await analyzeLetterheadFile(
      'landscape.pdf',
      Buffer.from(await landscape.save())
    )
    expect(portraitAnalysis.safeZone.topMarginPt).toBeGreaterThan(landscapeAnalysis.safeZone.topMarginPt)
    expect(landscapeAnalysis.safeZone.leftMarginPt).toBeGreaterThan(portraitAnalysis.safeZone.leftMarginPt)

    const docx = Buffer.from(
      zipSync({
        'word/document.xml': strToU8(
          '<w:document><w:body><w:p><w:r><w:t>Page 1</w:t></w:r></w:p>' +
            '<w:p><w:r><w:br w:type="page"/><w:t>Page 2</w:t></w:r></w:p></w:body></w:document>'
        )
      })
    )
    const docxAnalysis = await analyzeLetterheadFile('two-pages.docx', docx)
    expect(docxAnalysis.pageCount).toBe(2)
  })

  it('rejects oversized or over-limit ZIP and base64 inputs', async () => {
    expect(() => decodeBase64WithLimit('A'.repeat(100), 10)).toThrow()
    expect(() => decodeBase64WithLimit(Buffer.from('abc').toString('base64'), 2)).toThrow()

    const threeEntries = zipSync({
      a: strToU8('1234'),
      b: strToU8('1234'),
      c: strToU8('1234')
    })
    expect(() => boundedUnzipSync(threeEntries, { maxEntries: 2 })).toThrow()
    expect(() => boundedUnzipSync(threeEntries, { maxEntryBytes: 3 })).toThrow()
    expect(() => boundedUnzipSync(threeEntries, { maxTotalBytes: 5 })).toThrow()

    const manyEntries: Record<string, Uint8Array> = {}
    for (let i = 0; i < 520; i++) manyEntries[`word/part${i}.xml`] = strToU8('<x/>')
    manyEntries['word/document.xml'] = strToU8('<w:document><w:body/></w:document>')
    const bombZip = Buffer.from(zipSync(manyEntries))
    await expect(analyzeLetterheadFile('bomb.docx', bombZip)).rejects.toThrow()
    expect(() =>
      fillDocxLetterhead({ templateBuffer: bombZip, paragraphs: [] })
    ).toThrow()
  })
})

describe('Project bundle round-trip and validation (TD-08, TD-05)', () => {
  it('round-trips project, sources, chunks, artifacts, versions and brand kit with remapped ids', async () => {
    const fake = createFakeBridge()
    const bridge = fake.bridge
    const studio = createOrchestrator(bridge, createMockLlm())

    await bridge.collections.upsert('projects', {
      id: 'p-old',
      name: 'Projeto Original',
      description: 'Desc',
      profile: 'general',
      groundingMode: 'sources_only',
      brandKitId: 'brand-old',
      archived: false,
      createdAt: 10,
      updatedAt: 10
    })
    await bridge.collections.upsert('brand_kits', {
      id: 'brand-old',
      projectId: 'p-old',
      name: 'Kit Original',
      institutionName: 'Inst',
      primaryColor: '#112233',
      secondaryColor: '',
      accentColor: '',
      headingFont: '',
      bodyFont: '',
      updatedAt: 10
    })
    await bridge.collections.upsert('sources', {
      id: 'src-old-1',
      projectId: 'p-old',
      kind: 'text',
      title: 'Fonte 1',
      status: 'ready',
      pinned: false,
      active: true,
      contentHash: 'h1',
      totalChars: 100,
      totalChunks: 2,
      summary: 'Resumo 1',
      createdAt: 10,
      updatedAt: 10
    })
    await bridge.collections.upsertMany('chunks', [
      {
        id: 'src-old-1#0',
        projectId: 'p-old',
        sourceId: 'src-old-1',
        sourceTitle: 'Fonte 1',
        chunkIndex: 0,
        pageOrSlide: 'p. 1',
        sectionTitle: 'Sec',
        text: 'Primeiro trecho',
        contentHash: 'c1'
      },
      {
        id: 'src-old-1#1',
        projectId: 'p-old',
        sourceId: 'src-old-1',
        sourceTitle: 'Fonte 1',
        chunkIndex: 1,
        pageOrSlide: 'p. 2',
        sectionTitle: 'Sec',
        text: 'Segundo trecho',
        contentHash: 'c2'
      }
    ])
    await bridge.collections.upsert('artifacts', {
      id: 'art-old-1',
      projectId: 'p-old',
      toolId: 'oficio',
      templateId: 'oficio-mrpr',
      title: 'Ofício',
      summary: 'Resumo',
      status: 'ready',
      currentVersion: 1,
      groundingMode: 'sources_only',
      providerUsed: 'mock',
      modelUsed: 'mock',
      structuredData: { title: 'Ofício', citations: [{ sourceId: 'src-old-1', locator: 'p. 1' }] },
      citations: [{ sourceId: 'src-old-1', sourceTitle: 'Fonte 1', locator: 'p. 1', snippet: 'Primeiro' }],
      previewSvgs: ['<svg/>'],
      exportFiles: { pdf: 'artifacts/art-old-1/v1/doc.pdf' },
      qaReport: { passed: true, checkedAt: 1, pagesOrSlidesChecked: 1, issues: [], repairsApplied: 0 },
      createdAt: 10,
      updatedAt: 10
    })
    await bridge.collections.upsert('artifact_versions', {
      id: 'art-old-1-v1',
      artifactId: 'art-old-1',
      versionNumber: 1,
      instruction: 'Gerar',
      structuredData: { title: 'Ofício' },
      citations: [{ sourceId: 'src-old-1', sourceTitle: 'Fonte 1', locator: 'p. 1' }],
      previewSvgs: [],
      exportFiles: { pdf: 'artifacts/art-old-1/v1/doc.pdf' },
      qaReport: { passed: true, checkedAt: 1, pagesOrSlidesChecked: 1, issues: [], repairsApplied: 0 },
      createdAt: 10
    })

    const exported = await studio.exportProjectBundle('p-old', 'en-US')
    const exportedFiles = unzipSync(new Uint8Array(Buffer.from(exported.base64, 'base64')))
    const exportedManifest = JSON.parse(strFromU8(exportedFiles['project.json']))
    expect(exportedManifest.schema).toBe('momai-docs-bundle-v2')
    expect(exportedManifest.chunks).toHaveLength(2)

    const imported = await studio.importProjectBundle(exported.base64, 'en-US')
    expect(imported.id).not.toBe('p-old')
    expect(imported.name).toBe('Projeto Original')
    expect(imported.brandKitId).toBeTruthy()
    expect(imported.brandKitId).not.toBe('brand-old')

    const importedKits = await bridge.collections.list('brand_kits', { where: { projectId: imported.id } })
    expect(importedKits).toHaveLength(1)
    expect(importedKits[0].id).toBe(imported.brandKitId)
    expect(importedKits[0].primaryColor).toBe('#112233')

    const importedSources = await bridge.collections.list('sources', { where: { projectId: imported.id } })
    expect(importedSources).toHaveLength(1)
    expect(importedSources[0].id).not.toBe('src-old-1')
    const newSourceId = importedSources[0].id

    const importedChunks = await bridge.collections.list('chunks', { where: { projectId: imported.id } })
    expect(importedChunks).toHaveLength(2)
    expect(importedChunks.every((chunk) => chunk.sourceId === newSourceId)).toBe(true)
    expect(importedChunks.map((chunk) => chunk.text).sort()).toEqual(['Primeiro trecho', 'Segundo trecho'])
    expect(importedChunks.every((chunk) => String(chunk.id).startsWith(newSourceId))).toBe(true)

    const importedArtifacts = await bridge.collections.list('artifacts', { where: { projectId: imported.id } })
    expect(importedArtifacts).toHaveLength(1)
    expect(importedArtifacts[0].id).not.toBe('art-old-1')
    expect(importedArtifacts[0].citations[0].sourceId).toBe(newSourceId)
    expect(importedArtifacts[0].structuredData.citations[0].sourceId).toBe(newSourceId)
    expect(importedArtifacts[0].exportFiles.pdf).toBe(`artifacts/${importedArtifacts[0].id}/v1/doc.pdf`)

    const importedVersions = await bridge.collections.list('artifact_versions', {
      where: { artifactId: importedArtifacts[0].id }
    })
    expect(importedVersions).toHaveLength(1)
    expect(importedVersions[0].citations[0].sourceId).toBe(newSourceId)
    expect(importedVersions[0].exportFiles.pdf).toBe(`artifacts/${importedArtifacts[0].id}/v1/doc.pdf`)
  })

  it('imports legacy v1 bundles and rejects unknown schemas, invalid shapes and oversized packages', async () => {
    const fake = createFakeBridge()
    const studio = createOrchestrator(fake.bridge, createMockLlm())

    const v1Zip = zipSync({
      'project.json': strToU8(
        JSON.stringify({
          schema: 'momai-docs-bundle-v1',
          exportedAt: 1,
          project: {
            id: 'p-legacy',
            name: 'Legacy',
            description: '',
            profile: 'general',
            groundingMode: 'sources_only',
            brandKitId: 'brand-legacy',
            archived: false,
            createdAt: 1,
            updatedAt: 1
          },
          sources: [
            {
              id: 'src-legacy',
              projectId: 'p-legacy',
              kind: 'text',
              title: 'Fonte Legacy',
              status: 'ready',
              pinned: false,
              active: true,
              contentHash: 'h',
              totalChars: 5,
              totalChunks: 0,
              summary: 'abc',
              createdAt: 1,
              updatedAt: 1
            }
          ],
          artifacts: [
            {
              id: 'art-legacy',
              projectId: 'p-legacy',
              toolId: 'oficio',
              templateId: 'oficio-mrpr',
              title: 'Legacy Artifact',
              citations: [{ sourceId: 'src-legacy', sourceTitle: 'Fonte Legacy', locator: 'p. 1' }],
              structuredData: {},
              previewSvgs: [],
              exportFiles: {},
              createdAt: 1,
              updatedAt: 1
            }
          ],
          brandKit: {
            id: 'brand-legacy',
            projectId: 'p-legacy',
            name: 'Kit Legacy'
          }
        })
      )
    })
    const legacy = await studio.importProjectBundle(Buffer.from(v1Zip).toString('base64'), 'en-US')
    expect(legacy.id).not.toBe('p-legacy')
    const legacySources = await fake.bridge.collections.list('sources', { where: { projectId: legacy.id } })
    expect(legacySources).toHaveLength(1)
    expect(legacySources[0].id).not.toBe('src-legacy')
    const legacyArtifacts = await fake.bridge.collections.list('artifacts', { where: { projectId: legacy.id } })
    expect(legacyArtifacts).toHaveLength(1)
    expect(legacyArtifacts[0].citations[0].sourceId).toBe(legacySources[0].id)
    expect(legacy.brandKitId).toBeTruthy()

    const makeBundleBase64 = (payload: unknown) =>
      Buffer.from(zipSync({ 'project.json': strToU8(JSON.stringify(payload)) })).toString('base64')

    await expect(
      studio.importProjectBundle(makeBundleBase64({ schema: 'momai-docs-bundle-v99', project: {} }), 'en-US')
    ).rejects.toThrow(/Invalid \.momai-docs package/)

    await expect(
      studio.importProjectBundle(
        makeBundleBase64({
          schema: 'momai-docs-bundle-v2',
          project: { id: 'p', name: 'P' },
          sources: 'not-an-array',
          artifacts: [],
          chunks: []
        }),
        'en-US'
      )
    ).rejects.toThrow(/Invalid \.momai-docs package/)

    await expect(
      studio.importProjectBundle(
        Buffer.from(zipSync({ 'project.json': strToU8('{broken json') })).toString('base64'),
        'en-US'
      )
    ).rejects.toThrow(/Invalid \.momai-docs package/)

    const tooManyEntries: Record<string, Uint8Array> = {}
    for (let i = 0; i < 70; i++) tooManyEntries[`f${i}.txt`] = strToU8('x')
    tooManyEntries['project.json'] = strToU8('{}')
    await expect(
      studio.importProjectBundle(Buffer.from(zipSync(tooManyEntries)).toString('base64'), 'en-US')
    ).rejects.toThrow(/Invalid \.momai-docs package/)

    await expect(
      studio.importProjectBundle('A'.repeat(23_000_000), 'en-US')
    ).rejects.toThrow(/Invalid \.momai-docs package/)
  })
})

describe('Citations and sources_only grounding (TD-14, TD-15)', () => {
  async function seedSolarProject(bridge: HostBridge) {
    await bridge.collections.upsert('projects', {
      id: 'p-cit',
      name: 'Projeto Solar',
      description: '',
      profile: 'general',
      groundingMode: 'sources_only',
      archived: false,
      createdAt: 1,
      updatedAt: 1
    })
    await bridge.collections.upsert('sources', {
      id: 'src-solar',
      projectId: 'p-cit',
      kind: 'text',
      title: 'Relatório Solar',
      status: 'ready',
      pinned: false,
      active: true,
      contentHash: 'solar',
      totalChars: 100,
      totalChunks: 2,
      summary: 'Solar',
      createdAt: 1,
      updatedAt: 1
    })
    await bridge.collections.upsertMany('chunks', [
      {
        id: 'src-solar#0',
        projectId: 'p-cit',
        sourceId: 'src-solar',
        sourceTitle: 'Relatório Solar',
        chunkIndex: 0,
        pageOrSlide: 'p. 1',
        sectionTitle: 'Energia',
        text: 'A energia solar reduziu custos em 28% em 2026.',
        contentHash: 'c1'
      },
      {
        id: 'src-solar#1',
        projectId: 'p-cit',
        sourceId: 'src-solar',
        sourceTitle: 'Relatório Solar',
        chunkIndex: 1,
        pageOrSlide: 'p. 2',
        sectionTitle: 'Água',
        text: 'O reúso de água pluvial atendeu os jardins.',
        contentHash: 'c2'
      }
    ])
  }

  const xlsxData = {
    workbookTitle: 'Resumo Solar',
    sheets: [{ name: 'Dados', headers: ['Indicador'], rows: [['Energia solar']] }]
  }

  it('drops fabricated citations, repairs invalid locator/snippet/title and validates against retrieved chunks', async () => {
    const fake = createFakeBridge()
    await seedSolarProject(fake.bridge)
    const llm = createMockLlm({
      structuredData: {
        ...xlsxData,
        citations: [
          { sourceId: 'src-solar', sourceTitle: 'Título Inventado', locator: 'p. 1', snippet: 'energia solar' },
          { sourceId: 'src-fake', sourceTitle: 'Fake', locator: 'p. 1', snippet: 'nada' },
          { sourceId: 'src-solar', sourceTitle: 'Errado', locator: 'p. 99', snippet: 'água pluvial' },
          { sourceId: 'src-solar', sourceTitle: 'Errado', locator: 'p. 2', snippet: 'trecho inventado' }
        ]
      }
    })
    const studio = createOrchestrator(fake.bridge, llm)
    const artifact = await studio.generateArtifact({
      projectId: 'p-cit',
      toolId: 'xlsx',
      templateId: 'xlsx-analitico',
      instructions: 'Resumo sobre energia solar e água',
      groundingMode: 'sources_only',
      locale: 'en-US'
    })

    expect(artifact.citations.map((c) => `${c.sourceId}:${c.locator}`)).toEqual([
      'src-solar:p. 1',
      'src-solar:p. 2'
    ])
    expect(artifact.citations.every((c) => c.sourceId === 'src-solar')).toBe(true)
    expect(artifact.citations.every((c) => c.sourceTitle === 'Relatório Solar')).toBe(true)
    expect(artifact.citations[0].snippet).toBe('energia solar')
    expect(artifact.citations[1].snippet).toBe('água pluvial')
    expect(artifact.citations.some((c) => c.sourceId === 'src-fake')).toBe(false)
    expect(artifact.groundingMode).toBe('sources_only')
  })

  it('never lets an empty LLM citations array erase retrieved citations in sources_only', async () => {
    const fake = createFakeBridge()
    await seedSolarProject(fake.bridge)
    const llm = createMockLlm({ structuredData: { ...xlsxData, citations: [] } })
    const studio = createOrchestrator(fake.bridge, llm)
    const artifact = await studio.generateArtifact({
      projectId: 'p-cit',
      toolId: 'xlsx',
      templateId: 'xlsx-analitico',
      instructions: 'Resumo sobre energia solar',
      groundingMode: 'sources_only',
      locale: 'en-US'
    })
    expect(artifact.citations.length).toBeGreaterThan(0)
    expect(artifact.citations.every((c) => c.sourceId === 'src-solar')).toBe(true)
    expect(artifact.citations.some((c) => c.locator === 'p. 1')).toBe(true)
    expect((artifact.structuredData as any).citations.length).toBeGreaterThan(0)
  })

  it('recomputes citations on refine instead of retaining stale citations', async () => {
    const fake = createFakeBridge()
    await fake.bridge.collections.upsert('projects', {
      id: 'p-refine',
      name: 'Projeto Refine',
      description: '',
      profile: 'general',
      groundingMode: 'sources_only',
      archived: false,
      createdAt: 1,
      updatedAt: 1
    })
    await fake.bridge.collections.upsert('sources', {
      id: 'src-new',
      projectId: 'p-refine',
      kind: 'text',
      title: 'Fonte Nova',
      status: 'ready',
      pinned: false,
      active: true,
      contentHash: 'new',
      totalChars: 100,
      totalChunks: 1,
      summary: 'Nova',
      createdAt: 1,
      updatedAt: 1
    })
    await fake.bridge.collections.upsert('chunks', {
      id: 'src-new#0',
      projectId: 'p-refine',
      sourceId: 'src-new',
      sourceTitle: 'Fonte Nova',
      chunkIndex: 0,
      pageOrSlide: 'p. 3',
      sectionTitle: 'Dados',
      text: 'Novo dado sobre água pluvial e custos.',
      contentHash: 'new-c1'
    })
    await fake.bridge.collections.upsert('artifacts', {
      id: 'art-refine',
      projectId: 'p-refine',
      toolId: 'xlsx',
      templateId: 'xlsx-analitico',
      title: 'Planilha',
      summary: '',
      status: 'ready',
      currentVersion: 1,
      groundingMode: 'sources_only',
      providerUsed: 'mock',
      modelUsed: 'mock',
      structuredData: xlsxData,
      citations: [{ sourceId: 'src-old', sourceTitle: 'Antiga', locator: 'p. 9', snippet: 'antigo' }],
      previewSvgs: [],
      exportFiles: {},
      qaReport: { passed: true, checkedAt: 1, pagesOrSlidesChecked: 1, issues: [], repairsApplied: 0 },
      createdAt: 1,
      updatedAt: 1
    })
    const llm = createMockLlm({
      structuredData: {
        ...xlsxData,
        citations: [{ sourceId: 'src-old', sourceTitle: 'Antiga', locator: 'p. 9', snippet: 'antigo' }]
      }
    })
    const studio = createOrchestrator(fake.bridge, llm)
    const updated = await studio.refineArtifact({
      artifactId: 'art-refine',
      instruction: 'Atualizar dados sobre água pluvial',
      locale: 'en-US'
    })
    expect(updated.citations.some((c) => c.sourceId === 'src-old')).toBe(false)
    expect(updated.citations.length).toBeGreaterThan(0)
    expect(updated.citations[0].sourceId).toBe('src-new')
    expect(updated.citations[0].locator).toBe('p. 3')

    const versions = await fake.bridge.collections.list('artifact_versions', {
      where: { artifactId: 'art-refine' }
    })
    expect(versions).toHaveLength(1)
    expect(versions[0].citations[0].sourceId).toBe('src-new')
  })

  it('fails sources_only generation with a localized error when retrieval is empty', async () => {
    const fake = createFakeBridge()
    await fake.bridge.collections.upsert('projects', {
      id: 'p-empty',
      name: 'Projeto Vazio',
      description: '',
      profile: 'general',
      groundingMode: 'sources_only',
      archived: false,
      createdAt: 1,
      updatedAt: 1
    })
    const llm = createMockLlm({ structuredData: xlsxData })
    const studio = createOrchestrator(fake.bridge, llm)
    await expect(
      studio.generateArtifact({
        projectId: 'p-empty',
        toolId: 'xlsx',
        templateId: 'xlsx-analitico',
        instructions: 'Gerar sem fontes',
        groundingMode: 'sources_only',
        locale: 'en-US'
      })
    ).rejects.toThrow(/Sources only.*Add at least one source/)

    const artifacts = await fake.bridge.collections.list('artifacts', { where: { projectId: 'p-empty' } })
    expect(artifacts).toHaveLength(0)
    expect(llm.calls.structured).toHaveLength(0)
  })
})

describe('Storage lifecycle and TTS cache (TD-11)', () => {
  it('cascades deleteProject across rows, versions, chunks, brand kits and session files', async () => {
    const fake = createFakeBridge()
    const bridge = fake.bridge
    const studio = createOrchestrator(bridge, createMockLlm())

    for (const projectId of ['p-del', 'p-other']) {
      await bridge.collections.upsert('projects', {
        id: projectId,
        name: projectId,
        description: '',
        profile: 'general',
        groundingMode: 'sources_only',
        archived: false,
        createdAt: 1,
        updatedAt: 1
      })
      await bridge.collections.upsert('brand_kits', {
        id: `brand-${projectId}`,
        projectId,
        name: 'Kit'
      })
      await bridge.collections.upsert('sources', {
        id: `src-${projectId}`,
        projectId,
        kind: 'file',
        title: 'Fonte',
        status: 'ready',
        pinned: false,
        active: true,
        contentHash: 'h',
        totalChars: 1,
        totalChunks: 1,
        summary: '',
        extractedImages: [
          {
            id: 'img',
            sourceId: `src-${projectId}`,
            sourceTitle: 'Fonte',
            relativePath: `sources/${projectId}/src-${projectId}/img.png`,
            mimeType: 'image/png'
          }
        ],
        createdAt: 1,
        updatedAt: 1
      })
      await bridge.sessionFiles.write(`sources/${projectId}/src-${projectId}/img.png`, 'img')
      await bridge.sessionFiles.write(`artifacts/art-${projectId}/v1/doc.pdf`, 'pdf')
    }

    const chunks: Array<Record<string, unknown>> = []
    for (let i = 0; i < 510; i++) {
      chunks.push({
        id: `src-p-del#${i}`,
        projectId: 'p-del',
        sourceId: 'src-p-del',
        chunkIndex: i,
        text: `chunk ${i}`,
        contentHash: `c${i}`
      })
    }
    chunks.push({
      id: 'chunk-other',
      projectId: 'p-other',
      sourceId: 'src-p-other',
      chunkIndex: 0,
      text: 'other',
      contentHash: 'other'
    })
    await bridge.collections.upsertMany('chunks', chunks)
    await bridge.collections.upsert('artifacts', {
      id: 'art-p-del',
      projectId: 'p-del',
      toolId: 'xlsx',
      title: 'A',
      structuredData: {},
      citations: [],
      previewSvgs: [],
      exportFiles: { pdf: 'artifacts/art-p-del/v1/doc.pdf' },
      qaReport: {},
      currentVersion: 1,
      groundingMode: 'sources_only',
      status: 'ready',
      providerUsed: 'm',
      modelUsed: 'm',
      summary: '',
      templateId: 'xlsx-analitico',
      createdAt: 1,
      updatedAt: 1
    })
    await bridge.collections.upsert('artifact_versions', {
      id: 'art-p-del-v1',
      artifactId: 'art-p-del',
      versionNumber: 1,
      structuredData: {},
      citations: [],
      previewSvgs: [],
      exportFiles: {},
      qaReport: {},
      createdAt: 1
    })
    await bridge.collections.upsert('artifacts', {
      id: 'art-p-other',
      projectId: 'p-other',
      toolId: 'xlsx',
      title: 'B',
      structuredData: {},
      citations: [],
      previewSvgs: [],
      exportFiles: {},
      qaReport: {},
      currentVersion: 1,
      groundingMode: 'sources_only',
      status: 'ready',
      providerUsed: 'm',
      modelUsed: 'm',
      summary: '',
      templateId: 'xlsx-analitico',
      createdAt: 1,
      updatedAt: 1
    })
    await bridge.collections.upsert('tts_cache', {
      projectId: 'p-del',
      cacheKey: 'k',
      audioBase64: 'YQ==',
      createdAt: Date.now()
    })
    // More than the 200-row batch limit forces paginated cascade deletion.
    for (let i = 0; i < 205; i++) {
      await bridge.collections.upsert('artifacts', {
        id: `art-bulk-${i}`,
        projectId: 'p-del',
        toolId: 'xlsx',
        title: `Bulk ${i}`,
        structuredData: {},
        citations: [],
        previewSvgs: [],
        exportFiles: {},
        qaReport: {},
        currentVersion: 1,
        groundingMode: 'sources_only',
        status: 'ready',
        providerUsed: 'm',
        modelUsed: 'm',
        summary: '',
        templateId: 'xlsx-analitico',
        createdAt: 1,
        updatedAt: 1
      })
    }

    await studio.deleteProject('p-del')

    expect(await bridge.collections.list('projects', { where: { id: 'p-del' } })).toHaveLength(0)
    expect(await bridge.collections.list('projects', { where: { id: 'p-other' } })).toHaveLength(1)
    expect(await bridge.collections.list('sources', { where: { projectId: 'p-del' } })).toHaveLength(0)
    expect(await bridge.collections.list('sources', { where: { projectId: 'p-other' } })).toHaveLength(1)
    expect(await bridge.collections.list('artifacts', { where: { projectId: 'p-del' } })).toHaveLength(0)
    expect(await bridge.collections.list('artifacts', { where: { projectId: 'p-other' } })).toHaveLength(1)
    expect(await bridge.collections.list('chunks', { where: { projectId: 'p-del' } })).toHaveLength(0)
    expect(await bridge.collections.list('chunks', { where: { projectId: 'p-other' } })).toHaveLength(1)
    expect(await bridge.collections.list('artifact_versions', { where: { artifactId: 'art-p-del' } })).toHaveLength(0)
    expect(await bridge.collections.list('brand_kits', { where: { projectId: 'p-del' } })).toHaveLength(0)
    expect(await bridge.collections.list('brand_kits', { where: { projectId: 'p-other' } })).toHaveLength(1)
    expect(await bridge.collections.list('tts_cache', { where: { projectId: 'p-del' } })).toHaveLength(0)

    const remainingFiles = await bridge.sessionFiles.list()
    expect(remainingFiles.some((path) => path.startsWith('sources/p-del/'))).toBe(false)
    expect(remainingFiles.some((path) => path.startsWith('artifacts/art-p-del/'))).toBe(false)
    expect(remainingFiles).toContain('sources/p-other/src-p-other/img.png')
    expect(remainingFiles).toContain('artifacts/art-p-other/v1/doc.pdf')
  })

  it('deduplicates sources before expensive ingest side effects and cleans up legacy duplicates', async () => {
    const fake = createFakeBridge()
    const bridge = fake.bridge
    let ocrCalls = 0
    const llm = {
      ...createMockLlm(),
      async analyzeImage() {
        ocrCalls += 1
        return { text: 'Texto extraído da imagem', visionAvailable: true }
      }
    } as any
    llm.getCapabilities = async () => ({
      provider: 'mock',
      model: 'mock-model',
      contextWindowTokens: 8192,
      maxOutputTokens: 2048,
      visionSupported: true,
      structuredOutputSupported: true,
      streamingSupported: false,
      isLocal: true
    })
    const studio = createOrchestrator(bridge, llm)
    const imageBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64')

    const first = await studio.addSource({
      projectId: 'p-dedup',
      kind: 'file',
      fileName: 'foto.png',
      mimeType: 'image/png',
      contentBase64: imageBase64
    })
    const second = await studio.addSource({
      projectId: 'p-dedup',
      kind: 'file',
      fileName: 'foto.png',
      mimeType: 'image/png',
      contentBase64: imageBase64
    })
    expect(second.id).toBe(first.id)
    expect(ocrCalls).toBe(1)
    expect(await bridge.collections.list('sources', { where: { projectId: 'p-dedup' } })).toHaveLength(1)
    expect(await bridge.sessionFiles.list(`sources/p-dedup/${first.id}/`)).toHaveLength(1)

    // Simulate a legacy source without inputHash: post-ingest contentHash dedup
    // must still win and remove session files written for the new source id.
    const legacyRecord = { ...first, inputHash: undefined }
    await bridge.collections.upsert('sources', legacyRecord as unknown as Record<string, unknown>)
    const third = await studio.addSource({
      projectId: 'p-dedup',
      kind: 'file',
      fileName: 'foto.png',
      mimeType: 'image/png',
      contentBase64: imageBase64
    })
    expect(third.id).toBe(first.id)
    expect(ocrCalls).toBe(2)
    const filesAfter = await bridge.sessionFiles.list('sources/p-dedup/')
    expect(filesAfter).toHaveLength(1)
    expect(filesAfter[0]).toContain(first.id)
  })

  it('returns a source placeholder immediately and finalizes indexing in the background', async () => {
    const fake = createFakeBridge()
    const studio = createOrchestrator(fake.bridge, createMockLlm())
    const placeholder = await studio.enqueueSource({
      projectId: 'p-bg',
      kind: 'text',
      title: 'Nota em segundo plano',
      text: '# Topico\n\nConteudo suficiente para gerar pelo menos um trecho indexado no projeto.'
    })
    expect(placeholder.status).toBe('indexing')
    expect(placeholder.totalChunks).toBe(0)

    await studio.waitForPendingSources()
    const rows = await fake.bridge.collections.list('sources', { where: { projectId: 'p-bg' } })
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(placeholder.id)
    expect(rows[0].status).toBe('ready')
    expect(Number(rows[0].totalChunks)).toBeGreaterThan(0)
    const chunks = await fake.bridge.collections.list('chunks', { where: { projectId: 'p-bg' } })
    expect(chunks.length).toBeGreaterThan(0)
  })

  it('marks background ingestion failures on the source instead of failing the add request', async () => {
    const fake = createFakeBridge()
    const studio = createOrchestrator(fake.bridge, createMockLlm())
    const placeholder = await studio.enqueueSource({
      projectId: 'p-bg-error',
      kind: 'url',
      url: 'http://127.0.0.1/private'
    })
    expect(placeholder.status).toBe('indexing')
    await studio.waitForPendingSources()
    const rows = await fake.bridge.collections.list('sources', { where: { projectId: 'p-bg-error' } })
    expect(rows).toHaveLength(1)
    expect(rows[0].status).toBe('error')
    expect(rows[0].errorReason).toBeTruthy()
  })

  it('sets the onboarding flag only after sample project and source succeed and is idempotent', async () => {
    const fake = createFakeBridge()
    const studio = createOrchestrator(fake.bridge, createMockLlm())
    fake.failNextUpsert('sources')

    await expect(studio.ensureOnboardingSampleProject('en-US')).rejects.toThrow()
    expect(fake.kv.get('onboarding_sample_seeded')).not.toBe(true)
    expect(await fake.bridge.collections.list('projects')).toHaveLength(0)
    expect(await fake.bridge.collections.list('sources')).toHaveLength(0)
    expect(await fake.bridge.collections.list('chunks')).toHaveLength(0)

    const first = await studio.ensureOnboardingSampleProject('en-US')
    expect(first).toHaveLength(1)
    expect(fake.kv.get('onboarding_sample_seeded')).toBe(true)
    expect(await fake.bridge.collections.list('projects')).toHaveLength(1)
    expect(await fake.bridge.collections.list('sources')).toHaveLength(1)

    const second = await studio.ensureOnboardingSampleProject('en-US')
    expect(second).toHaveLength(1)
    expect(await fake.bridge.collections.list('projects')).toHaveLength(1)
    expect(await fake.bridge.collections.list('sources')).toHaveLength(1)
  })

  it('bounds and scopes the podcast TTS cache with TTL and a per-project entry cap', async () => {
    const fake = createFakeBridge()
    const bridge = fake.bridge
    const audioBase64 = buildSilenceWav(300).toString('base64')
    let synthCalls = 0
    const tts = {
      async listVoices() {
        return [
          { id: 'vA', name: 'A', language: 'pt-BR', gender: 'female' },
          { id: 'vB', name: 'B', language: 'pt-BR', gender: 'male' }
        ]
      },
      async getConfig() {
        return { engine: 'phonon', voice: 'vA', speed: 1 }
      },
      async synthesize() {
        synthCalls += 1
        return { audioBase64, mimeType: 'audio/wav' }
      }
    }
    const render = (projectId: string, text: string) =>
      renderPodcastArtifact({
        bridge,
        projectId,
        tts,
        title: 'Ep',
        turns: [{ id: 't1', speaker: 'hostA', speakerName: 'Ana', text }]
      })

    await render('p-a', 'Primeira fala.')
    await render('p-a', 'Primeira fala.')
    expect(synthCalls).toBe(1)
    await render('p-b', 'Primeira fala.')
    expect(synthCalls).toBe(2)
    const cacheA = await bridge.collections.list('tts_cache', { where: { projectId: 'p-a' } })
    const cacheB = await bridge.collections.list('tts_cache', { where: { projectId: 'p-b' } })
    expect(cacheA).toHaveLength(1)
    expect(cacheB).toHaveLength(1)

    // Expired entries are removed by TTL pruning.
    await bridge.collections.upsert('tts_cache', {
      projectId: 'p-a',
      cacheKey: 'expired-key',
      audioBase64,
      createdAt: Date.now() - TTS_CACHE_TTL_MS - 10_000
    })
    await render('p-a', 'Segunda fala.')
    const afterTtl = await bridge.collections.list('tts_cache', { where: { projectId: 'p-a' } })
    expect(afterTtl.some((row) => row.cacheKey === 'expired-key')).toBe(false)

    // Cap oldest entries above MAX.
    const baseTime = Date.now() - 100_000
    for (let i = 0; i < TTS_CACHE_MAX_ENTRIES_PER_PROJECT + 5; i++) {
      await bridge.collections.upsert('tts_cache', {
        projectId: 'p-cap',
        cacheKey: `seed-${i}`,
        audioBase64,
        createdAt: baseTime + i
      })
    }
    await pruneTtsCache(bridge, 'p-cap')
    const capped = await bridge.collections.list('tts_cache', { where: { projectId: 'p-cap' } })
    expect(capped.length).toBeLessThanOrEqual(TTS_CACHE_MAX_ENTRIES_PER_PROJECT)
  })
})
