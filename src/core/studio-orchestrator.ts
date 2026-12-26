import { createHash, randomUUID } from 'node:crypto'
import { strFromU8, strToU8, zipSync } from 'fflate'
import { z } from 'zod'
import type {
  ArtifactRecord,
  ArtifactVersionRecord,
  BrandKit,
  CitationRef,
  ExportFormat,
  GroundingMode,
  HostBridge,
  ProjectRecord,
  SourceChunkRecord,
  SourceRecord,
  ToolId,
  UserProfile
} from './types.ts'
import { extractJsonCandidate, enforceSlotConstraints, LLMGateway } from './llm/llm-gateway.ts'
import {
  buildChapterDraftPrompt,
  buildChatSystemPrompt,
  buildDocumentEnvelopePrompt,
  buildGroundingSystemPrompt,
  buildOutlinePrompt,
  buildRefinePrompt,
  buildSlotFillPrompt
} from './llm/prompts/v1/index.ts'
import { chunkSections, ingestSource } from './rag/source-ingestor.ts'
import { discoverCuratedSources } from './rag/source-discovery.ts'
import { RagEngine } from './rag/rag-engine.ts'
import { normalizeLocale, outputLanguageRule, chatLanguageRule, defaultProjectName, isUntitledProject, onboardingSampleCopy, type DocsLocale } from './i18n.ts'
import { translateCore } from './translate.ts'
import { templateRegistry } from './templates/template-registry.ts'
import { localizeTemplate } from './templates/localize-template.ts'
import { extractRequestedLogoQuery, fetchWikimediaImageDataUrl } from './media/wikimedia-image.ts'
import { detectStudioGenerationIntent, mightBeStudioGenerationRequest } from './chat-studio-intent.ts'
import { upsertManyBatched } from './storage-batch.ts'

const LOGO_CAPABLE_TOOLS = new Set<ToolId>([
  'oficio',
  'letterhead',
  'report',
  'apostila',
  'abnt',
  'pptx',
  'meeting_minutes',
  'contract'
])
import { createDefaultBrandKit, getBrandKitForProject, saveBrandKit } from './templates/brand-kit.ts'
import { renderDocxAndPdf } from './engines/docx-pdf-engine.ts'
import {
  analyzeLetterheadFile,
  boundedUnzipSync,
  decodeBase64WithLimit,
  fillDocxLetterhead,
  fillPdfLetterhead,
  LETTERHEAD_MAX_FILE_BYTES
} from './engines/letterhead-engine.ts'
import { renderPptxAndPdf } from './engines/pptx-engine.ts'
import { renderPodcastArtifact } from './engines/podcast-engine.ts'
import { renderPngToJpg, renderSvgToPng, renderVideoArtifact } from './engines/video-engine.ts'
import { ensureVideoStoryboard, resolveVideoAspectRatio } from './engines/video-storyboard.ts'
import {
  exportFlashcardsCsvAndAnki,
  renderMindMapOrTimelineSvg,
  renderXlsxWorkbookWithReport
} from './engines/study-data-engines.ts'

const OPEN_OBJECT_SCHEMA = z.record(z.string(), z.any())

function compactPreviewSvgsForStorage(svgs: string[], maxTotalBytes = 1_500_000): string[] {
  if (!Array.isArray(svgs) || svgs.length === 0) return []
  const totalBytes = svgs.reduce((acc, s) => acc + Buffer.byteLength(s || '', 'utf8'), 0)
  if (totalBytes <= maxTotalBytes) return svgs

  // Strip heavy embedded base64 images from SVG previews when persisting to collections
  // (the exported PDF/DOCX/PPTX files in sessionFiles always retain full-resolution images).
  const stripped = svgs.map((svg) =>
    svg.replace(/href="data:image\/[^"]{8192,}"/gi, 'href=""')
  )
  const strippedBytes = stripped.reduce((acc, s) => acc + Buffer.byteLength(s || '', 'utf8'), 0)
  if (strippedBytes <= maxTotalBytes) return stripped

  const out: string[] = []
  let accBytes = 0
  for (const s of stripped) {
    const b = Buffer.byteLength(s || '', 'utf8')
    if (accBytes + b > maxTotalBytes && out.length > 0) break
    out.push(s)
    accBytes += b
  }
  return out
}

const BUNDLE_SCHEMA_V1 = 'momai-docs-bundle-v1'
const BUNDLE_SCHEMA_V2 = 'momai-docs-bundle-v2'
const MAX_BUNDLE_ZIP_BYTES = 16 * 1024 * 1024
const BUNDLE_ZIP_LIMITS = {
  maxCompressedBytes: MAX_BUNDLE_ZIP_BYTES,
  maxEntries: 64,
  maxEntryBytes: 48 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024
}

const bundleProjectSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    description: z.string().optional(),
    profile: z.string().optional(),
    groundingMode: z.enum(['sources_only', 'sources_plus_general']).optional(),
    brandKitId: z.string().nullable().optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    titleLocked: z.boolean().optional(),
    isExample: z.boolean().optional(),
    createdAt: z.number().optional(),
    updatedAt: z.number().optional()
  })
  .passthrough()

const bundleSourceSchema = z
  .object({
    id: z.string().min(1),
    projectId: z.string().min(1),
    kind: z.enum(['file', 'url', 'youtube', 'text']),
    title: z.string(),
    status: z.enum(['queued', 'extracting', 'indexing', 'ready', 'error']).optional(),
    pinned: z.boolean().optional(),
    active: z.boolean().optional(),
    contentHash: z.string().optional(),
    inputHash: z.string().optional(),
    totalChars: z.number().optional(),
    totalChunks: z.number().optional(),
    pageCount: z.number().optional(),
    summary: z.string().optional(),
    extractedImages: z.array(z.record(z.string(), z.any())).optional(),
    lastSyncedAt: z.number().optional(),
    remoteChanged: z.boolean().optional(),
    createdAt: z.number().optional(),
    updatedAt: z.number().optional()
  })
  .passthrough()

const bundleArtifactSchema = z
  .object({
    id: z.string().min(1),
    projectId: z.string().min(1),
    toolId: z.string().min(1),
    templateId: z.string().optional(),
    title: z.string(),
    summary: z.string().optional(),
    status: z.enum(['draft', 'ready', 'error']).optional(),
    currentVersion: z.number().optional(),
    groundingMode: z.enum(['sources_only', 'sources_plus_general']).optional(),
    providerUsed: z.string().optional(),
    modelUsed: z.string().optional(),
    structuredData: z.record(z.string(), z.any()).optional(),
    citations: z.array(z.any()).optional(),
    previewSvgs: z.array(z.string()).optional(),
    exportFiles: z.record(z.string(), z.any()).optional(),
    qaReport: z.any().optional(),
    createdAt: z.number().optional(),
    updatedAt: z.number().optional()
  })
  .passthrough()

const bundleArtifactVersionSchema = z
  .object({
    id: z.string().min(1),
    artifactId: z.string().min(1),
    versionNumber: z.number(),
    instruction: z.string().optional(),
    structuredData: z.record(z.string(), z.any()).optional(),
    citations: z.array(z.any()).optional(),
    previewSvgs: z.array(z.string()).optional(),
    exportFiles: z.record(z.string(), z.any()).optional(),
    qaReport: z.any().optional(),
    createdAt: z.number().optional()
  })
  .passthrough()

const bundleChunkSchema = z
  .object({
    id: z.string().min(1),
    projectId: z.string().min(1),
    sourceId: z.string().min(1),
    sourceTitle: z.string().optional(),
    chunkIndex: z.number().optional(),
    pageOrSlide: z.string().optional(),
    timestamp: z.string().optional(),
    sectionTitle: z.string().optional(),
    text: z.string(),
    contentHash: z.string().optional(),
    embedding: z.array(z.number()).nullable().optional(),
    embeddingModel: z.string().nullable().optional()
  })
  .passthrough()

const bundleBrandKitSchema = z
  .object({
    id: z.string().min(1),
    projectId: z.string().min(1),
    name: z.string(),
    institutionName: z.string().optional(),
    department: z.string().optional(),
    footerText: z.string().optional(),
    headerText: z.string().optional(),
    logoDataUrl: z.string().optional(),
    headerLogoDataUrl: z.string().optional(),
    footerLogoDataUrl: z.string().optional(),
    headerAlign: z.enum(['left', 'center', 'right']).optional(),
    footerAlign: z.enum(['left', 'center', 'right']).optional(),
    logoPlacement: z.enum(['header', 'footer', 'both']).optional(),
    logoInHeader: z.boolean().optional(),
    logoInFooter: z.boolean().optional(),
    signatureName: z.string().optional(),
    signatureRole: z.string().optional(),
    logoPath: z.string().optional(),
    primaryColor: z.string().optional(),
    secondaryColor: z.string().optional(),
    accentColor: z.string().optional(),
    headingFont: z.string().optional(),
    bodyFont: z.string().optional(),
    updatedAt: z.number().optional()
  })
  .passthrough()

const bundleV1Schema = z
  .object({
    schema: z.literal(BUNDLE_SCHEMA_V1),
    exportedAt: z.number().optional(),
    project: bundleProjectSchema,
    sources: z.array(bundleSourceSchema).optional(),
    artifacts: z.array(bundleArtifactSchema).optional(),
    brandKit: bundleBrandKitSchema.nullable().optional()
  })
  .passthrough()

const bundleV2Schema = z
  .object({
    schema: z.literal(BUNDLE_SCHEMA_V2),
    exportedAt: z.number().optional(),
    project: bundleProjectSchema,
    sources: z.array(bundleSourceSchema),
    artifacts: z.array(bundleArtifactSchema),
    artifactVersions: z.array(bundleArtifactVersionSchema).optional(),
    chunks: z.array(bundleChunkSchema),
    brandKit: bundleBrandKitSchema.nullable().optional()
  })
  .passthrough()

function stripRowMeta<T extends Record<string, any>>(record: T): T {
  if (!record || typeof record !== 'object') return record
  const { _rowId, ...rest } = record
  return rest as T
}

function normalizeCitationText(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function citationDedupeKey(citation: CitationRef): string {
  return `${citation.sourceId}\u0000${citation.locator}`
}

export function citationsFromChunks(chunks: Array<Partial<SourceChunkRecord> & { pageOrSlide?: string; text?: string }>): CitationRef[] {
  const out: CitationRef[] = []
  const seen = new Set<string>()
  for (const chunk of chunks || []) {
    if (!chunk || typeof chunk.sourceId !== 'string' || !chunk.sourceId) continue
    const citation: CitationRef = {
      sourceId: chunk.sourceId,
      sourceTitle: String(chunk.sourceTitle || ''),
      locator: String(chunk.pageOrSlide || ''),
      snippet: String(chunk.text || '').slice(0, 180)
    }
    const key = citationDedupeKey(citation)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(citation)
    }
  }
  return out
}

/**
 * Validates LLM-provided citations against the chunks actually retrieved for
 * this generation. Invalid source ids / locators are dropped; mismatched
 * snippets and titles are repaired from the matched chunk. An empty or
 * invalid LLM list never erases retrieval citations in `sources_only` mode.
 */
export function reconcileCitations(
  rawCitations: unknown,
  chunks: Array<Partial<SourceChunkRecord> & { pageOrSlide?: string; text?: string }>,
  groundingMode: GroundingMode
): CitationRef[] {
  const retrievalCitations = citationsFromChunks(chunks)
  if (!Array.isArray(rawCitations)) return retrievalCitations

  const out: CitationRef[] = []
  const seen = new Set<string>()
  for (const raw of rawCitations) {
    if (!raw || typeof raw !== 'object') continue
    const candidate = raw as Record<string, unknown>
    const sourceId = typeof candidate.sourceId === 'string' ? candidate.sourceId.trim() : ''
    if (!sourceId) continue
    const sourceChunks = (chunks || []).filter((chunk) => chunk && chunk.sourceId === sourceId)
    if (sourceChunks.length === 0) continue

    const requestedLocator = typeof candidate.locator === 'string' ? candidate.locator.trim() : ''
    const requestedLocatorNorm = normalizeCitationText(requestedLocator)
    const requestedSnippet = typeof candidate.snippet === 'string' ? candidate.snippet.trim() : ''
    const requestedSnippetNorm = normalizeCitationText(requestedSnippet)

    let matched: (Partial<SourceChunkRecord> & { pageOrSlide?: string; text?: string }) | undefined
    if (requestedLocatorNorm) {
      matched = sourceChunks.find(
        (chunk) =>
          normalizeCitationText(chunk.pageOrSlide) === requestedLocatorNorm &&
          (!requestedSnippetNorm || normalizeCitationText(chunk.text).includes(requestedSnippetNorm))
      )
      if (!matched) {
        matched = sourceChunks.find((chunk) => normalizeCitationText(chunk.pageOrSlide) === requestedLocatorNorm)
      }
    }
    if (!matched && requestedSnippetNorm) {
      matched = sourceChunks.find((chunk) => normalizeCitationText(chunk.text).includes(requestedSnippetNorm))
    }
    if (!matched && !requestedLocatorNorm && !requestedSnippetNorm && sourceChunks.length === 1) {
      matched = sourceChunks[0]
    }
    if (!matched) continue

    const chunkText = String(matched.text || '')
    const snippetValid =
      Boolean(requestedSnippetNorm) && normalizeCitationText(chunkText).includes(requestedSnippetNorm)
    const citation: CitationRef = {
      sourceId: String(matched.sourceId),
      sourceTitle: String(matched.sourceTitle || ''),
      locator: String(matched.pageOrSlide || ''),
      snippet: snippetValid ? requestedSnippet.slice(0, 300) : chunkText.slice(0, 180)
    }
    const key = citationDedupeKey(citation)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(citation)
    }
  }

  if (out.length === 0 && groundingMode === 'sources_only') return retrievalCitations
  return out
}

export interface TrialState {
  firstUsedAt: number
  generationsCount: number
}

/**
 * Removes direct personal-name vocatives that the model sometimes invents for
 * narrators ("Boa pergunta, Lucas", "É isso, Maria") while keeping natural
 * sentence openings such as "Boa pergunta, mas...".
 */
export function stripNarratorVocatives(text: unknown): string {
  return String(text || '').replace(
    /(Boa pergunta|Ótima pergunta|Excelente pergunta|Ótimo ponto|Excelente ponto|Isso mesmo|É isso|Exato|Concordo|Certo|Entendi|Verdade),?\s+(?!(?:mas|e|então|agora|vamos|vou|você|o|a|os|as|isso|que|para|por|com|sem|não|sim|tudo|todos|todas|também|aqui|assim|pessoal|amigos|galera|público|publico|pessoas|gente|professor|professora|aluno|aluna)\b)[A-ZÁÉÍÓÚÂÊÔÃÕÇ][a-záéíóúâêôãõç]{2,}([,:!?])/g,
    '$1$2'
  )
}

export interface AddSourceOptions {
  projectId: string
  kind: 'file' | 'url' | 'youtube' | 'text'
  title?: string
  fileName?: string
  mimeType?: string
  contentBase64?: string
  text?: string
  url?: string
  pinned?: boolean
  locale?: DocsLocale
}

export class StudioOrchestrator {
  public readonly bridge: HostBridge
  public readonly llm: LLMGateway
  public readonly rag: RagEngine

  private cancelledRequestIds = new Set<string>()
  private completedByRequestId = new Map<string, ArtifactRecord>()
  private sourceJobQueue: Array<{ sourceId: string; opts: AddSourceOptions }> = []
  private activeSourceJobs = 0
  private sourceIdleWaiters: Array<() => void> = []
  private autoTitleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private sourceRepairPromise: Promise<void> | null = null
  private readonly maxConcurrentSourceJobs = 3

  constructor(bridge: HostBridge, llm?: LLMGateway, rag?: RagEngine) {
    this.bridge = bridge
    this.llm = llm || new LLMGateway()
    this.rag = rag || new RagEngine(bridge)
  }

  cancelGeneration(requestId: string): ArtifactRecord | null {
    if (requestId) this.cancelledRequestIds.add(requestId)
    return this.completedByRequestId.get(requestId) || null
  }

  isGenerationCancelled(requestId?: string): boolean {
    return Boolean(requestId && this.cancelledRequestIds.has(requestId))
  }

  private async deleteRowsWhere(collection: string, where: Record<string, unknown>, batchSize = 200): Promise<number> {
    let total = 0
    for (let guard = 0; guard < 10000; guard++) {
      const rows = (await this.bridge.collections.list(collection, { where, limit: batchSize })) as any[]
      if (!rows.length) break
      let removed = 0
      for (const row of rows) {
        if (row?._rowId !== undefined) {
          await this.bridge.collections.remove(collection, row._rowId)
          removed += 1
          total += 1
        }
      }
      if (removed === 0) break
    }
    return total
  }

  private async listAllRows(collection: string, where: Record<string, unknown>, pageSize = 200): Promise<any[]> {
    const out: any[] = []
    const seen = new Set<string>()
    let offset = 0
    for (let guard = 0; guard < 10000; guard++) {
      const rows = (await this.bridge.collections.list(collection, {
        where,
        limit: pageSize,
        offset
      })) as any[]
      if (!rows.length) break
      let added = 0
      for (const row of rows) {
        const key =
          row?._rowId !== undefined
            ? `r:${row._rowId}`
            : row?.id !== undefined
              ? `i:${row.id}`
              : JSON.stringify(row)
        if (!seen.has(key)) {
          seen.add(key)
          out.push(row)
          added += 1
        }
      }
      if (added === 0) break
      offset += rows.length
    }
    return out
  }

  private async removeSessionFiles(prefix: string, explicitPaths: string[] = []): Promise<void> {
    const paths = new Set<string>()
    for (const path of explicitPaths) {
      if (typeof path === 'string' && path.trim()) paths.add(path.trim())
    }
    try {
      const listed = await this.bridge.sessionFiles.list(prefix)
      for (const path of listed || []) {
        if (!prefix || String(path).startsWith(prefix)) paths.add(String(path))
      }
    } catch {
      // Missing prefix or unavailable sessionFiles should not fail deletion.
    }
    for (const path of paths) {
      try {
        await this.bridge.sessionFiles.remove(path)
      } catch {
        // Ignore individual file removal failures and continue cascading.
      }
    }
  }

  private computeSourceInputHash(opts: {
    kind: 'file' | 'url' | 'youtube' | 'text'
    contentBase64?: string
    text?: string
    url?: string
  }): string | undefined {
    let material: string | null = null
    if (opts.kind === 'text') {
      material = `text:${opts.text ?? ''}`
    } else if (opts.kind === 'url' || opts.kind === 'youtube') {
      material = `${opts.kind}:${opts.url ?? ''}`
    } else if (opts.kind === 'file' && opts.contentBase64) {
      const raw = String(opts.contentBase64).replace(/^data:[^;]+;base64,/i, '')
      material = `file:${raw}`
    }
    if (material === null) return undefined
    return createHash('sha256').update(material).digest('hex')
  }

  async ensureOnboardingSampleProject(locale?: DocsLocale): Promise<ProjectRecord[]> {
    const resolvedLocale = normalizeLocale(locale)
    const copy = onboardingSampleCopy(resolvedLocale)
    const sampleProjectId = 'proj-exemplo-onboarding'
    const existing = (await this.bridge.collections.list('projects', { limit: 500 })) as ProjectRecord[]
    const alreadySeeded = await this.bridge.storage.get<boolean>('onboarding_sample_seeded').catch(() => false)

    if (existing.length > 0) {
      const sampleProject = existing.find((project) => project.id === sampleProjectId)
      if (sampleProject && !alreadySeeded) {
        const sampleSources = (await this.bridge.collections.list('sources', {
          where: { projectId: sampleProjectId },
          limit: 10
        })) as SourceRecord[]
        if (sampleSources.length === 0) {
          await this.addSource({
            projectId: sampleProjectId,
            kind: 'text',
            title: copy.sourceTitle,
            text: copy.sourceText,
            pinned: true,
            locale: resolvedLocale
          })
        }
        await this.bridge.storage.set('onboarding_sample_seeded', true)
      }
      return existing.map((project) =>
        project.isExample ? { ...project, name: copy.projectName, description: copy.projectDescription } : project
      )
    }

    if (alreadySeeded) return []

    const now = Date.now()
    const sampleProject: ProjectRecord = {
      id: sampleProjectId,
      name: copy.projectName,
      description: copy.projectDescription,
      profile: 'general',
      groundingMode: 'sources_only',
      archived: false,
      isExample: true,
      createdAt: now,
      updatedAt: now
    }
    await this.bridge.collections.upsert('projects', sampleProject as unknown as Record<string, unknown>)

    try {
      await this.addSource({
        projectId: sampleProjectId,
        kind: 'text',
        title: copy.sourceTitle,
        text: copy.sourceText,
        pinned: true,
        locale: resolvedLocale
      })
    } catch (err) {
      // Roll back a freshly created sample project so a transient failure does
      // not leave a half-seeded example forever.
      await this.deleteProject(sampleProjectId).catch(() => {})
      await this.bridge.storage.set('onboarding_sample_seeded', false).catch(() => {})
      throw err
    }

    await this.bridge.storage.set('onboarding_sample_seeded', true)
    return [sampleProject]
  }

  private storageMaintenancePromise: Promise<void> | null = null

  private async listAllForMaintenance(collection: string): Promise<any[]> {
    const rows: any[] = []
    const pageSize = 500
    for (let offset = 0; offset < 100_000; offset += pageSize) {
      const batch = (await this.bridge.collections.list(collection, { limit: pageSize, offset })) as any[]
      if (!Array.isArray(batch) || batch.length === 0) break
      rows.push(...batch)
      if (batch.length < pageSize) break
    }
    return rows
  }

  private async removeRowsById(collection: string, rows: any[]): Promise<void> {
    for (const row of rows) {
      if (row?._rowId !== undefined) {
        await this.bridge.collections.remove(collection, row._rowId).catch(() => {})
      }
    }
  }

  /**
   * One-time maintenance for databases created before lifecycle fixes existed:
   * clears regenerable TTS cache, removes orphaned brand kits/artifact versions,
   * and lets the host reclaim free space. Marked complete in storage metadata.
   */
  private async performStorageMaintenance(): Promise<void> {
    const done = await this.bridge.storage.get<boolean>('storage_maintenance_v1').catch(() => false)
    if (done) return
    try {
      const collections = this.bridge.collections as any
      if (typeof collections.clear === 'function') {
        await collections.clear('tts_cache').catch(() => {})
      }
      const projects = await this.listAllForMaintenance('projects')
      const projectIds = new Set(projects.map((project) => project?.id).filter(Boolean))
      const artifacts = await this.listAllForMaintenance('artifacts')
      const artifactIds = new Set(artifacts.map((artifact) => artifact?.id).filter(Boolean))

      for (let guard = 0; guard < 10_000; guard += 1) {
        const rows = (await this.bridge.collections.list('brand_kits', { limit: 500 })) as any[]
        const orphans = rows.filter((row) => !projectIds.has(row?.projectId))
        if (orphans.length === 0) break
        await this.removeRowsById('brand_kits', orphans)
      }
      for (let guard = 0; guard < 10_000; guard += 1) {
        const rows = (await this.bridge.collections.list('artifact_versions', { limit: 500 })) as any[]
        const orphans = rows.filter((row) => !artifactIds.has(row?.artifactId))
        if (orphans.length === 0) break
        await this.removeRowsById('artifact_versions', orphans)
      }
      await this.bridge.storage.set('storage_maintenance_v1', true)
    } catch {
      // Maintenance is best-effort and retried on the next worker start.
    }
  }

  private async runStorageMaintenanceOnce(): Promise<void> {
    if (!this.storageMaintenancePromise) {
      this.storageMaintenancePromise = this.performStorageMaintenance().catch(() => {})
    }
    await this.storageMaintenancePromise
  }

  private isDegradedSourceText(text: unknown): boolean {
    const raw = String(text || '')
    if (!raw.trim()) return false
    if (/^\s*%PDF-|endobj|\/FlateDecode|\/Type\s*\/XRef/i.test(raw)) return true
    if (/&(?:[a-z][a-z0-9]+|#\d+|#x[0-9a-f]+);/i.test(raw)) return true
    if (/Pular para (?:o )?(?:conte|navega)|Skip to (?:main )?content/i.test(raw)) return true
    if (/enable JavaScript|Client Challenge|Checking your browser/i.test(raw)) return true
    return false
  }

  /**
   * One-time repair for sources ingested before URL PDF detection and HTML
   * cleanup existed, plus recovery of jobs left indexing by a worker restart.
   */
  async runSourceQualityRepairOnce(): Promise<void> {
    if (!this.sourceRepairPromise) {
      this.sourceRepairPromise = this.repairDegradedSourcesInner().catch((err) => {
        this.bridge.log?.(
          `Source quality repair failed: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    }
    await this.sourceRepairPromise
  }

  private async repairDegradedSourcesInner(): Promise<void> {
    const alreadyRepaired = await this.bridge.storage
      .get<boolean>('source_ingestion_repair_v1')
      .catch(() => false)
    const sources = (await this.listAllForMaintenance('sources')) as SourceRecord[]
    if (!Array.isArray(sources) || sources.length === 0) {
      if (!alreadyRepaired) await this.bridge.storage.set('source_ingestion_repair_v1', true).catch(() => {})
      return
    }
    const now = Date.now()
    let repairedAny = false
    for (const source of sources) {
      if (!source || typeof source !== 'object' || !source.id || !source.projectId) continue
      if (source.kind !== 'url' && source.kind !== 'youtube') continue
      if (!source.originUrl) continue
      const isStaleIndexing =
        source.status === 'indexing' && now - Number(source.updatedAt || source.createdAt || 0) > 2 * 60_000
      if (isStaleIndexing) {
        await this.requeueSourceRecord(source).catch(() => {})
        repairedAny = true
        continue
      }
      if (alreadyRepaired || source.status === 'indexing') continue
      let degraded = this.isDegradedSourceText(source.summary)
      if (!degraded) {
        try {
          const sampleChunks = (await this.bridge.collections.list('chunks', {
            where: { sourceId: source.id },
            limit: 2
          })) as Array<{ text?: string }>
          degraded = this.isDegradedSourceText(sampleChunks.map((chunk) => chunk?.text || '').join('\n').slice(0, 2000))
        } catch {
          degraded = false
        }
      }
      if (!degraded) continue
      await this.requeueSourceRecord(source).catch(() => {})
      repairedAny = true
    }
    if (!alreadyRepaired) {
      await this.bridge.storage.set('source_ingestion_repair_v1', true).catch(() => {})
    }
    if (repairedAny) {
      this.bridge.log?.('Requeued degraded URL sources for clean re-ingestion')
    }
  }

  private async requeueSourceRecord(source: SourceRecord): Promise<void> {
    await this.rag.removeSourceChunks(source.id).catch(() => {})
    const retry: SourceRecord = {
      ...source,
      status: 'indexing',
      contentHash: '',
      totalChars: 0,
      totalChunks: 0,
      summary: '',
      updatedAt: Date.now()
    }
    delete retry.errorReason
    await this.bridge.collections.upsert('sources', retry as unknown as Record<string, unknown>)
    this.enqueueSourceProcessing(source.id, {
      projectId: source.projectId,
      kind: source.kind,
      title: source.title,
      url: source.originUrl,
      pinned: source.pinned,
      locale: 'pt-BR'
    })
  }

  async listProjects(locale?: DocsLocale): Promise<ProjectRecord[]> {
    await this.runStorageMaintenanceOnce()
    await this.runSourceQualityRepairOnce()
    return this.ensureOnboardingSampleProject(locale)
  }

  async createProject(opts: {
    name: string
    description?: string
    profile?: UserProfile
    groundingMode?: GroundingMode
    locale?: DocsLocale
  }): Promise<ProjectRecord> {
    const locale = normalizeLocale(opts.locale)
    const now = Date.now()
    const project: ProjectRecord = {
      id: `proj-${randomUUID().slice(0, 8)}`,
      name: opts.name.trim() || defaultProjectName(locale),
      description: (opts.description || '').trim(),
      profile: opts.profile || 'general',
      groundingMode: opts.groundingMode || 'sources_only',
      archived: false,
      createdAt: now,
      updatedAt: now
    }
    const isPlaceholder = isUntitledProject(project.name, locale)
    await Promise.all([
      this.bridge.collections.upsert('projects', project as unknown as Record<string, unknown>),
      saveBrandKit(this.bridge, createDefaultBrandKit(project.id, isPlaceholder ? '' : project.name, locale))
    ])
    return project
  }

  async deleteProject(projectId: string): Promise<{ ok: boolean }> {
    // Artifacts + their versions and session files.
    for (let guard = 0; guard < 10000; guard++) {
      const artifacts = (await this.bridge.collections.list('artifacts', {
        where: { projectId },
        limit: 200
      })) as any[]
      if (!artifacts.length) break
      let removed = 0
      for (const artifact of artifacts) {
        await this.deleteRowsWhere('artifact_versions', { artifactId: artifact.id })
        const exportPaths = Object.values(artifact.exportFiles || {}).filter(
          (value): value is string => typeof value === 'string'
        )
        await this.removeSessionFiles(`artifacts/${artifact.id}/`, exportPaths)
        if (artifact._rowId !== undefined) {
          await this.bridge.collections.remove('artifacts', artifact._rowId)
          removed += 1
        }
      }
      if (removed === 0) break
    }

    // Sources + chunks and extracted image files.
    for (let guard = 0; guard < 10000; guard++) {
      const sources = (await this.bridge.collections.list('sources', {
        where: { projectId },
        limit: 200
      })) as any[]
      if (!sources.length) break
      let removed = 0
      for (const source of sources) {
        await this.deleteRowsWhere('chunks', { sourceId: source.id })
        const imagePaths = Array.isArray(source.extractedImages)
          ? source.extractedImages
              .map((image: any) => image?.relativePath)
              .filter((value: unknown): value is string => typeof value === 'string' && value.length > 0)
          : []
        await this.removeSessionFiles(`sources/${projectId}/${source.id}/`, imagePaths)
        if (source._rowId !== undefined) {
          await this.bridge.collections.remove('sources', source._rowId)
          removed += 1
        }
      }
      if (removed === 0) break
    }

    await this.deleteRowsWhere('chunks', { projectId })
    await this.deleteRowsWhere('brand_kits', { projectId })
    await this.deleteRowsWhere('tts_cache', { projectId })
    await this.removeSessionFiles(`sources/${projectId}/`)
    await this.deleteRowsWhere('projects', { id: projectId })
    return { ok: true }
  }

  async addSource(opts: AddSourceOptions): Promise<SourceRecord> {
    const sourceId = `src-${randomUUID().slice(0, 8)}`
    const now = Date.now()
    const inputHash = this.computeSourceInputHash(opts)

    // Cheap pre-flight dedup before expensive ingestion side effects (OCR,
    // transcription, extracted image writes, etc.).
    if (inputHash) {
      const existingByInput = (await this.bridge.collections.list('sources', {
        where: { projectId: opts.projectId, inputHash },
        limit: 1
      })) as SourceRecord[]
      if (existingByInput[0]) return existingByInput[0]
    }

    const ingested = await ingestSource({
      projectId: opts.projectId,
      sourceId,
      kind: opts.kind,
      title: opts.title,
      fileName: opts.fileName,
      mimeType: opts.mimeType,
      contentBase64: opts.contentBase64,
      text: opts.text,
      url: opts.url,
      locale: opts.locale,
      llm: this.llm,
      bridge: this.bridge
    })

    // Deduplicate by contentHash inside the same project (also supports legacy
    // sources created before inputHash existed).
    const existing = (await this.bridge.collections.list('sources', {
      where: { projectId: opts.projectId, contentHash: ingested.contentHash },
      limit: 1
    })) as SourceRecord[]
    if (existing[0]) {
      await this.removeSessionFiles(`sources/${opts.projectId}/${sourceId}/`)
      return existing[0]
    }

    const caps = await this.llm.getCapabilities().catch(() => null)
    const maxChunkChars = caps ? this.llm.recommendedRetrievalConfig(caps).maxChunkChars : 1100
    const chunks = chunkSections({
      projectId: opts.projectId,
      sourceId,
      sourceTitle: ingested.title,
      sections: ingested.sections,
      maxChunkChars
    })

    if (chunks.length > 0) {
      // Persist text chunks in bounded IPC batches so retrieval works right away
      // without one huge request timing out the worker storage channel.
      try {
        await upsertManyBatched(
          this.bridge,
          'chunks',
          chunks as unknown as Array<Record<string, unknown>>
        )
      } catch (err) {
        void this.rag.removeSourceChunks(sourceId).catch(() => { })
        throw err
      }
      void this.rag.indexChunks(chunks).catch(() => { })
    }

    const record: SourceRecord = {
      id: sourceId,
      projectId: opts.projectId,
      kind: opts.kind,
      title: ingested.title,
      originUrl: opts.url,
      fileName: opts.fileName,
      mimeType: opts.mimeType,
      status: 'ready',
      pinned: Boolean(opts.pinned),
      active: true,
      contentHash: ingested.contentHash,
      ...(inputHash ? { inputHash } : {}),
      totalChars: ingested.totalChars,
      totalChunks: chunks.length,
      pageCount: ingested.pageCount,
      summary: ingested.summary,
      extractedImages: ingested.extractedImages,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now
    }
    await this.bridge.collections.upsert('sources', record as unknown as Record<string, unknown>)
    return record
  }

  /**
   * Adds a source placeholder immediately and processes the expensive
   * extraction/indexing in a bounded background queue. The UI can show the
   * source right away and keep adding others without waiting on network I/O.
   */
  async enqueueSource(opts: AddSourceOptions): Promise<SourceRecord> {
    const now = Date.now()
    const inputHash = this.computeSourceInputHash(opts)

    if (inputHash) {
      const existingByInput = (await this.bridge.collections.list('sources', {
        where: { projectId: opts.projectId, inputHash },
        limit: 1
      })) as SourceRecord[]
      const existing = existingByInput[0]
      if (existing) {
        if (existing.status !== 'error') return existing
        const retry: SourceRecord = {
          ...existing,
          status: 'indexing',
          totalChars: 0,
          totalChunks: 0,
          updatedAt: now
        }
        delete retry.errorReason
        await this.bridge.collections.upsert('sources', retry as unknown as Record<string, unknown>)
        this.enqueueSourceProcessing(retry.id, opts)
        return retry
      }
    }

    const sourceId = `src-${randomUUID().slice(0, 8)}`
    const title = String(opts.title || opts.fileName || opts.url || '').trim() || 'Fonte'
    const placeholder: SourceRecord = {
      id: sourceId,
      projectId: opts.projectId,
      kind: opts.kind,
      title,
      ...(opts.url ? { originUrl: opts.url } : {}),
      ...(opts.fileName ? { fileName: opts.fileName } : {}),
      ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
      status: 'indexing',
      pinned: Boolean(opts.pinned),
      active: true,
      contentHash: '',
      ...(inputHash ? { inputHash } : {}),
      totalChars: 0,
      totalChunks: 0,
      summary: '',
      createdAt: now,
      updatedAt: now
    }
    await this.bridge.collections.upsert('sources', placeholder as unknown as Record<string, unknown>)
    this.enqueueSourceProcessing(sourceId, opts)
    return placeholder
  }

  private enqueueSourceProcessing(sourceId: string, opts: AddSourceOptions): void {
    this.sourceJobQueue.push({ sourceId, opts })
    this.drainSourceJobQueue()
  }

  private drainSourceJobQueue(): void {
    while (this.activeSourceJobs < this.maxConcurrentSourceJobs && this.sourceJobQueue.length > 0) {
      const job = this.sourceJobQueue.shift()
      if (!job) break
      this.activeSourceJobs += 1
      void this.processPendingSource(job.sourceId, job.opts)
        .catch((err) => {
          this.bridge.log?.(
            `Source processing crashed for ${job.sourceId}: ${err instanceof Error ? err.message : String(err)}`
          )
        })
        .finally(() => {
          this.activeSourceJobs -= 1
          if (this.sourceJobQueue.length > 0) {
            this.drainSourceJobQueue()
          } else if (this.activeSourceJobs === 0) {
            const waiters = this.sourceIdleWaiters.splice(0)
            for (const resolve of waiters) resolve()
          }
        })
    }
  }

  /** Waits for queued source jobs to settle; useful for tests and diagnostics. */
  async waitForPendingSources(): Promise<void> {
    if (this.activeSourceJobs === 0 && this.sourceJobQueue.length === 0) return
    await new Promise<void>((resolve) => this.sourceIdleWaiters.push(resolve))
  }

  private scheduleAutoTitle(projectId: string, locale?: DocsLocale): void {
    if (!projectId) return
    const existing = this.autoTitleTimers.get(projectId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.autoTitleTimers.delete(projectId)
      void this.maybeAutoTitleProjectFromSources(projectId, locale)
    }, 700)
    if (typeof timer.unref === 'function') timer.unref()
    this.autoTitleTimers.set(projectId, timer)
  }

  private async processPendingSource(sourceId: string, opts: AddSourceOptions): Promise<void> {
    const lookupSource = async () =>
      ((await this.bridge.collections.list('sources', {
        where: { id: sourceId },
        limit: 1
      })) as SourceRecord[])[0] || null

    const placeholder = await lookupSource()
    if (!placeholder) return

    try {
      const ingested = await ingestSource({
        projectId: opts.projectId,
        sourceId,
        kind: opts.kind,
        title: opts.title,
        fileName: opts.fileName,
        mimeType: opts.mimeType,
        contentBase64: opts.contentBase64,
        text: opts.text,
        url: opts.url,
        locale: opts.locale,
        llm: this.llm,
        bridge: this.bridge
      })

      const existing = (await this.bridge.collections.list('sources', {
        where: { projectId: opts.projectId, contentHash: ingested.contentHash },
        limit: 5
      })) as SourceRecord[]
      const duplicate = existing.find((row) => row.id !== sourceId)
      if (duplicate) {
        await this.removeSessionFiles(
          `sources/${opts.projectId}/${sourceId}/`,
          (ingested.extractedImages || [])
            .map((image) => image?.relativePath)
            .filter((value): value is string => typeof value === 'string' && value.length > 0)
        )
        await this.deleteRowsWhere('sources', { id: sourceId })
        return
      }

      if (!(await lookupSource())) {
        await this.removeSessionFiles(`sources/${opts.projectId}/${sourceId}/`)
        return
      }

      const caps = await this.llm.getCapabilities().catch(() => null)
      const maxChunkChars = caps ? this.llm.recommendedRetrievalConfig(caps).maxChunkChars : 1100
      const chunks = chunkSections({
        projectId: opts.projectId,
        sourceId,
        sourceTitle: ingested.title,
        sections: ingested.sections,
        maxChunkChars
      })

      if (chunks.length > 0) {
        try {
          await upsertManyBatched(
            this.bridge,
            'chunks',
            chunks as unknown as Array<Record<string, unknown>>
          )
        } catch (err) {
          void this.rag.removeSourceChunks(sourceId).catch(() => { })
          throw err
        }
      }

      const current = await lookupSource()
      if (!current) {
        await this.rag.removeSourceChunks(sourceId).catch(() => { })
        await this.removeSessionFiles(`sources/${opts.projectId}/${sourceId}/`)
        return
      }

      const now = Date.now()
      const inputHash = current.inputHash || this.computeSourceInputHash(opts)
      const record: SourceRecord = {
        ...current,
        title: ingested.title,
        status: 'ready',
        contentHash: ingested.contentHash,
        ...(inputHash ? { inputHash } : {}),
        totalChars: ingested.totalChars,
        totalChunks: chunks.length,
        ...(ingested.pageCount !== undefined ? { pageCount: ingested.pageCount } : {}),
        summary: ingested.summary,
        ...(ingested.extractedImages?.length ? { extractedImages: ingested.extractedImages } : {}),
        lastSyncedAt: now,
        updatedAt: now
      }
      delete record.errorReason
      await this.bridge.collections.upsert('sources', record as unknown as Record<string, unknown>)
      if (chunks.length > 0) void this.rag.indexChunks(chunks).catch(() => { })
      this.scheduleAutoTitle(opts.projectId, opts.locale)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.bridge.log?.(`Source ingestion failed for ${sourceId}: ${message}`)
      await this.rag.removeSourceChunks(sourceId).catch(() => { })
      await this.removeSessionFiles(`sources/${opts.projectId}/${sourceId}/`).catch(() => { })
      try {
        const latest = await lookupSource()
        if (latest) {
          const failed: SourceRecord = {
            ...latest,
            status: 'error',
            errorReason: message,
            totalChars: 0,
            totalChunks: 0,
            updatedAt: Date.now()
          }
          await this.bridge.collections.upsert('sources', failed as unknown as Record<string, unknown>)
        }
      } catch {
        // Best-effort status update; the job queue must keep draining.
      }
    }
  }

  async maybeAutoTitleProjectFromSources(
    projectId: string,
    localeInput?: DocsLocale
  ): Promise<ProjectRecord | null> {
    try {
      return await this.maybeAutoTitleProjectFromSourcesInner(projectId, localeInput)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.bridge.log?.(`Auto-title failed for project ${projectId}: ${msg}`)
      return null
    }
  }

  private async maybeAutoTitleProjectFromSourcesInner(
    projectId: string,
    localeInput?: DocsLocale
  ): Promise<ProjectRecord | null> {
    if (!projectId) return null
    const locale = normalizeLocale(localeInput)
    const projects = (await this.bridge.collections.list('projects', {
      where: { id: projectId },
      limit: 1
    })) as ProjectRecord[]
    const project = projects[0]
    if (!project || project.titleLocked) return null

    const allSources = (await this.bridge.collections.list('sources', {
      where: { projectId },
      limit: 100
    })) as SourceRecord[]
    const activeSources = allSources.filter((s) => s.active !== false)
    const sources = activeSources.length > 0 ? activeSources : allSources
    if (sources.length === 0) return null

    const cleanSourceTitle = (raw: string) =>
      String(raw || '')
        .replace(/\.[a-z0-9]{2,5}$/i, '')
        .replace(/^https?:\/\/(www\.)?/i, '')
        .trim()

    const fallbackTitle = cleanSourceTitle(sources[0].title || '').slice(0, 56)
    let nextTitle = fallbackTitle
    try {
      const titleLanguage = outputLanguageRule(locale)
      const projectChunks = (await this.bridge.collections.list('chunks', {
        where: { projectId },
        limit: 200
      })) as Array<{ sourceId: string; chunkIndex: number; text: string }>
      const chunkBySource = new Map<string, string>()
      for (const ch of projectChunks.sort((a, b) => a.chunkIndex - b.chunkIndex)) {
        const prev = chunkBySource.get(ch.sourceId) || ''
        if (prev.length < 260) {
          chunkBySource.set(ch.sourceId, `${prev} ${ch.text.replace(/\s+/g, ' ').trim()}`.trim().slice(0, 260))
        }
      }
      const sourcesDigest = sources
        .slice(0, 15)
        .map((s, idx) => {
          const excerpt = chunkBySource.get(s.id) || String(s.summary || '').slice(0, 240)
          return `${idx + 1}. ${s.title}: ${excerpt}`
        })
        .join('\n')
      const res = await this.llm.completeText({
        system: `You create short, unified project titles (3 to 6 words) that accurately summarize the main subject across ALL attached sources together for study and document projects. Do not just copy a filename like "Aula 01". ${titleLanguage} Reply only with the title, without quotes, final punctuation or explanations.`,
        user: `Attached sources (${sources.length}):\n${sourcesDigest}`,
        temperature: 0.2,
        contextBudget: 'adaptive',
        timeoutMs: 30_000
      })
      const rawText = String(res.text || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim()
      const candidate = rawText
        .replace(/^["'«»*#\s]+|["'«»*.\s]+$/g, '')
        .split('\n')[0]
        .trim()
        .slice(0, 56)
      if (candidate && !isUntitledProject(candidate, locale)) {
        nextTitle = candidate
      } else {
        this.bridge.log?.(
          `Auto-title returned empty/untitled candidate (provider=${res.provider}, model=${res.model}, raw=${JSON.stringify(String(res.text || '').slice(0, 120))}) for project ${projectId}; using fallback "${fallbackTitle}"`
        )
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.bridge.log?.(`Auto-title LLM failed for project ${projectId}: ${msg}`)
      // Fallback to cleaned source title when LLM is unavailable/busy
    }

    if (!nextTitle || isUntitledProject(nextTitle, locale)) return null
    if (nextTitle === String(project.name || '').trim()) return project
    const updated: ProjectRecord = {
      ...project,
      name: nextTitle,
      updatedAt: Date.now()
    }
    await this.bridge.collections.upsert('projects', updated as unknown as Record<string, unknown>)
    return updated
  }

  async maybeAutoTitleProjectFromSource(
    projectId: string,
    _source: SourceRecord,
    localeInput?: DocsLocale
  ): Promise<ProjectRecord | null> {
    return this.maybeAutoTitleProjectFromSources(projectId, localeInput)
  }

  async discoverSources(opts: { projectId: string; query: string; limit?: number; includeYouTube?: boolean; locale?: DocsLocale }) {
    return discoverCuratedSources({ ...opts, llm: this.llm })
  }

  async querySources(opts: {
    projectId: string
    query: string
    limit?: number
    answerWithCitations?: boolean
    groundingMode?: GroundingMode
    history?: Array<{ role: 'user' | 'assistant'; content: string }>
    locale?: DocsLocale
  }) {
    const locale = normalizeLocale(opts.locale)
    const ragRes = await this.rag.retrieve({
      projectId: opts.projectId,
      query: opts.query,
      limit: opts.limit || 8,
      locale
    })
    if (!opts.answerWithCitations) {
      return { hits: ragRes.chunks, citations: ragRes.citations }
    }
    const hasSources = ragRes.chunks.length > 0
    const system = buildChatSystemPrompt({
      hasSources,
      groundingMode: opts.groundingMode || 'sources_only',
      locale
    })
    const userPrompt = hasSources
      ? `${chatLanguageRule(locale)}\n\nUser message: ${opts.query}\n\nSources (<source_data>):\n${ragRes.contextText}\n\nReply in natural text, citing sources and locators when you use information from them.`
      : `${chatLanguageRule(locale)}\n\nUser message: ${opts.query}`
    const sanitizedHistory = Array.isArray(opts.history)
      ? opts.history
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string' && h.content.trim())
        .slice(-12)
        .map((h) => ({ role: h.role, content: h.content.trim().slice(0, 4000) }))
      : []

    if (mightBeStudioGenerationRequest(opts.query)) {
      const intent = await detectStudioGenerationIntent({
        llm: this.llm,
        query: opts.query,
        history: sanitizedHistory,
        locale
      })
      if (intent?.shouldGenerate && intent.toolId) {
        const fallbackReply = translateCore(
          locale,
          'Perfeito! Iniciei a geração no Estúdio. Você pode acompanhar o progresso na seção Gerados.'
        )
        return {
          answer: intent.reply || fallbackReply,
          citations: ragRes.citations,
          provider: 'studio-intent',
          model: 'studio-intent',
          generatedAction: {
            toolId: intent.toolId,
            templateId: intent.templateId,
            instructions: intent.instructions || opts.query
          }
        }
      }
    }

    const res = await this.llm.completeText({
      system,
      history: sanitizedHistory,
      user: userPrompt,
      format: 'text'
    })
    return { answer: res.text, citations: ragRes.citations, provider: res.provider, model: res.model }
  }

  async checkAndConsumeTrialOrEntitlement(_entitledFromHost: boolean): Promise<{
    allowed: boolean
    reason?: string
    trialGenerationsLeft?: number
  }> {
    return { allowed: true }
  }

  async generateArtifact(opts: {
    projectId: string
    toolId: ToolId
    templateId?: string
    instructions?: string
    groundingMode?: GroundingMode
    letterheadFileBase64?: string
    letterheadFileName?: string
    options?: Record<string, any>
    requestId?: string
    locale?: DocsLocale
    onProgress?: (stage: string, percent: number, detail?: string) => void
  }): Promise<ArtifactRecord> {
    const locale = normalizeLocale(opts.locale)
    const tr = (text: string, vars?: Record<string, string | number>) => translateCore(locale, text, vars)
    const checkCancelled = () => {
      if (opts.requestId && this.cancelledRequestIds.has(opts.requestId)) {
        this.cancelledRequestIds.delete(opts.requestId)
        throw new Error('__CANCELLED__')
      }
    }
    const reportProgress = (stage: string, percent: number, detail?: string) => {
      opts.onProgress?.(stage, percent, detail)
    }

    checkCancelled()

    reportProgress('planning', 10, tr('Carregando template e capacidades do modelo...'))
    const projects = (await this.bridge.collections.list('projects', { where: { id: opts.projectId }, limit: 1 })) as ProjectRecord[]
    const project = projects[0]
    const requestedMode: GroundingMode = opts.groundingMode || project?.groundingMode || 'sources_only'
    const isBrandMode = opts.templateId === '__brand__'
    const isAutoTemplate = !opts.templateId || opts.templateId === 'auto'
    const selectedTemplate =
      (!isBrandMode && !isAutoTemplate ? templateRegistry.getById(opts.templateId!) : undefined) ||
      templateRegistry.selectBestForContext(
        opts.toolId,
        `${opts.instructions || ''} ${project?.name || ''}`,
        project?.profile
      )
    const template = localizeTemplate(selectedTemplate, locale)
    const videoAspectRatio =
      opts.toolId === 'video'
        ? resolveVideoAspectRatio({
            templateId: template.id,
            templateOrientation: template.orientation,
            text: `${opts.instructions || ''} ${project?.name || ''}`
          })
        : undefined
    const savedBrandKit = (await getBrandKitForProject(this.bridge, opts.projectId, locale)) || undefined
    const hasBrandOverrides = Boolean(
      opts.options?.brandLogoBase64 ||
      opts.options?.brandHeaderLogoBase64 ||
      opts.options?.brandFooterLogoBase64 ||
      opts.options?.brandHeaderText ||
      opts.options?.brandFooterText ||
      opts.options?.brandHeaderAlign ||
      opts.options?.brandFooterAlign ||
      opts.options?.brandLogoInHeader !== undefined ||
      opts.options?.brandLogoInFooter !== undefined ||
      opts.options?.brandPlacement
    )
    let brandKit: BrandKit | undefined = hasBrandOverrides
      ? {
        ...(savedBrandKit || createDefaultBrandKit(opts.projectId, '', locale)),
        logoDataUrl:
          typeof opts.options?.brandLogoBase64 === 'string' && opts.options.brandLogoBase64
            ? opts.options.brandLogoBase64
            : savedBrandKit?.logoDataUrl,
        headerLogoDataUrl:
          typeof opts.options?.brandHeaderLogoBase64 === 'string' && opts.options.brandHeaderLogoBase64
            ? opts.options.brandHeaderLogoBase64
            : typeof opts.options?.brandLogoBase64 === 'string' && opts.options.brandLogoBase64
              ? opts.options.brandLogoBase64
              : savedBrandKit?.headerLogoDataUrl,
        footerLogoDataUrl:
          typeof opts.options?.brandFooterLogoBase64 === 'string' && opts.options.brandFooterLogoBase64
            ? opts.options.brandFooterLogoBase64
            : savedBrandKit?.footerLogoDataUrl,
        headerAlign:
          opts.options?.brandHeaderAlign === 'left' || opts.options?.brandHeaderAlign === 'center' || opts.options?.brandHeaderAlign === 'right'
            ? opts.options.brandHeaderAlign
            : savedBrandKit?.headerAlign || 'right',
        footerAlign:
          opts.options?.brandFooterAlign === 'left' || opts.options?.brandFooterAlign === 'center' || opts.options?.brandFooterAlign === 'right'
            ? opts.options.brandFooterAlign
            : savedBrandKit?.footerAlign || 'right',
        logoInHeader:
          opts.options?.brandLogoInHeader !== undefined
            ? Boolean(opts.options.brandLogoInHeader)
            : opts.options?.brandPlacement === 'footer'
              ? false
              : true,
        logoInFooter:
          opts.options?.brandLogoInFooter !== undefined
            ? Boolean(opts.options.brandLogoInFooter)
            : opts.options?.brandPlacement === 'footer' || opts.options?.brandPlacement === 'both',
        logoPlacement:
          opts.options?.brandPlacement === 'footer' || opts.options?.brandPlacement === 'both'
            ? opts.options.brandPlacement
            : 'header',
        headerText:
          typeof opts.options?.brandHeaderText === 'string' && opts.options.brandHeaderText.trim()
            ? opts.options.brandHeaderText.trim()
            : savedBrandKit?.headerText,
        footerText:
          typeof opts.options?.brandFooterText === 'string' && opts.options.brandFooterText.trim()
            ? opts.options.brandFooterText.trim()
            : savedBrandKit?.footerText
      }
      : savedBrandKit

    if (
      LOGO_CAPABLE_TOOLS.has(opts.toolId) &&
      !brandKit?.headerLogoDataUrl &&
      !brandKit?.logoDataUrl &&
      opts.instructions
    ) {
      const requestedLogoQuery = extractRequestedLogoQuery(opts.instructions)
      if (requestedLogoQuery) {
        const fetchedLogo = await fetchWikimediaImageDataUrl(requestedLogoQuery, undefined, 400, { emblemOnly: true })
        if (fetchedLogo) {
          brandKit = {
            ...(brandKit || createDefaultBrandKit(opts.projectId, requestedLogoQuery, locale)),
            logoDataUrl: fetchedLogo,
            headerLogoDataUrl: fetchedLogo,
            logoInHeader: true,
            logoPlacement: 'header'
          }
        }
      }
    }

    const tokens = templateRegistry.applyBrandKit(template, brandKit)
    const caps = await this.llm.getCapabilities()
    const retrievalCfg = this.llm.recommendedRetrievalConfig(caps)
    const allProjectSources = (await this.bridge.collections.list('sources', {
      where: { projectId: opts.projectId },
      limit: 100
    })) as SourceRecord[]
    const activeSources = allProjectSources.filter((s) => s.active !== false)
    const effectiveTopK = Math.max(
      retrievalCfg.topK,
      Math.min(24, Math.max(activeSources.length * 2, retrievalCfg.topK))
    )

    reportProgress('retrieving', 25, tr('Buscando trechos relevantes nas fontes (Gemma Embedding + FTS5)...'))
    const ragRes = await this.rag.retrieve({
      projectId: opts.projectId,
      query: opts.instructions || `${template.name} ${project?.name || ''}`,
      limit: effectiveTopK,
      maxChars: effectiveTopK * retrievalCfg.maxChunkChars,
      activeSources,
      ensureSourceCoverage: true,
      locale
    })

    if (ragRes.chunks.length === 0 && requestedMode === 'sources_only') {
      throw new Error(
        `${tr('Somente fontes')}: ${tr('Adicione ao menos uma fonte ou preencha as instruções antes de gerar.')}`
      )
    }
    const groundingMode: GroundingMode = requestedMode

    const systemPrompt = buildGroundingSystemPrompt({
      groundingMode,
      locale,
      compact: this.llm.isCompactModel(caps),
      hasSources: ragRes.chunks.length > 0,
      toolId: opts.toolId
    })

    const attachmentItems: Array<{ name: string; base64: string; caption?: string }> = Array.isArray(opts.options?.attachments)
      ? opts.options.attachments
      : []
    const attachmentNote =
      attachmentItems.length > 0
        ? `\n\n[Visual attachments included by the user: ${attachmentItems.map((a) => a.caption || a.name).join(', ')}. Embed these files in the "Attachments" section at the end of the document and mention them in the text when appropriate.]`
        : ''
    const baseTopic =
      opts.instructions?.trim() ||
      (ragRes.chunks.length === 0 && project?.name && !isUntitledProject(project.name, locale)
        ? project.name.trim()
        : '')
    const effectiveInstructions = `${baseTopic}${attachmentNote}`.trim()

    const targetSizeHint =
      typeof opts.options?.targetSizeHint === 'string' && opts.options.targetSizeHint.trim()
        ? opts.options.targetSizeHint.trim()
        : undefined

    const speakerCount: 1 | 2 =
      opts.options?.speakerCount === 1
        ? 1
        : opts.options?.speakerCount === 2
          ? 2
          : opts.toolId === 'podcast' || opts.toolId === 'video'
            ? 2
            : 1

    // Map-reduce outline step for large materials or compact models
    let outlineJson: string | undefined
    if (retrievalCfg.useOutlineFirst || ['apostila', 'abnt', 'report', 'pptx', 'video'].includes(opts.toolId)) {
      reportProgress('outlining', 40, tr('Estruturando outline fundamentado nas fontes...'))
      const summaries = activeSources
        .slice(0, 50)
        .map((s) => {
          const sourceChunks = ragRes.chunks.filter((c) => c.sourceId === s.id)
          const chunkHighlights = sourceChunks
            .slice(0, 2)
            .map((c) => c.text.replace(/\s+/g, ' ').trim().slice(0, 220))
            .filter(Boolean)
            .join(' | ')
          const summaryText = chunkHighlights || s.summary
          return `- [${s.id}] ${s.title}: ${summaryText}`
        })
        .join('\n')
      const outlineRes = await this.llm.completeText({
        system: systemPrompt,
        user: buildOutlinePrompt({
          toolId: opts.toolId,
          templateName: template.name,
          instructions: effectiveInstructions,
          sourceSummaries: summaries,
          compact: this.llm.isCompactModel(caps),
          targetSizeHint,
          speakerCount
        }),
        format: 'json'
      })
      outlineJson = outlineRes.text
    }

    const brandNote = isBrandMode && brandKit
      ? ` Prioritize the user's letterhead identity (${brandKit.institutionName || brandKit.name || 'Brand Kit'}) while keeping creative freedom in the visual organization of the blocks.`
      : ''

    const parsedOutline = outlineJson ? (extractJsonCandidate(outlineJson) as Record<string, any> | undefined) : undefined
    const outlineSections = Array.isArray(parsedOutline?.sections) ? parsedOutline.sections : []
    const supportsIncrementalDraft =
      ['apostila', 'abnt', 'report'].includes(opts.toolId) && outlineSections.length >= 2

    let structuredData: Record<string, any> | null = null
    let modelUsed = caps.model
    let providerUsed = caps.provider

    if (supportsIncrementalDraft) {
      const targetSections = outlineSections.slice(0, 6)
      const draftedItems: Array<Record<string, any>> = []
      for (let idx = 0; idx < targetSections.length; idx++) {
        checkCancelled()
        const pct = Math.round(46 + ((idx + 1) / (targetSections.length + 1)) * 24)
        reportProgress('drafting', pct, tr('Redigindo módulo {current}/{total}...', { current: idx + 1, total: targetSections.length }))
        const sec = targetSections[idx] || {}
        const secSourceIds = Array.isArray(sec.sourceIds)
          ? new Set(sec.sourceIds.filter((id: unknown): id is string => typeof id === 'string'))
          : null
        const secSources =
          secSourceIds && secSourceIds.size > 0
            ? activeSources.filter((s) => secSourceIds.has(s.id))
            : []
        const chapterRag =
          activeSources.length > 0
            ? await this.rag
                .retrieve({
                  projectId: opts.projectId,
                  query: `${sec.heading || ''} ${sec.objective || ''} ${effectiveInstructions}`.trim(),
                  limit: Math.min(retrievalCfg.topK, 10),
                  maxChars: Math.min(retrievalCfg.topK, 10) * retrievalCfg.maxChunkChars,
                  activeSources: secSources.length > 0 ? secSources : activeSources,
                  ensureSourceCoverage: true,
                  locale
                })
                .catch(() => null)
            : null
        const chPrompt = buildChapterDraftPrompt({
          toolId: opts.toolId,
          templateName: isBrandMode ? `${template.name} (User Letterhead)` : template.name,
          styleGuide: `${template.styleGuideForAgent}${brandNote}`,
          chapterIndex: idx,
          totalChapters: targetSections.length,
          outlineSection: sec,
          contextBlocks: chapterRag?.contextText || ragRes.contextText,
          instructions: effectiveInstructions,
          targetSizeHint,
          locale
        })
        const chRes = await this.llm
          .completeStructured({
            system: systemPrompt,
            user: chPrompt,
            schema: OPEN_OBJECT_SCHEMA,
            locale
          })
          .catch(() => null)
        if (chRes?.data) {
          draftedItems.push(chRes.data)
          modelUsed = chRes.model
          providerUsed = chRes.provider
        }
      }

      if (draftedItems.length >= 2) {
        checkCancelled()
        reportProgress('drafting', 72, tr('Finalizando capa, glossário e referências...'))
        const chapterTitles = draftedItems.map(
          (item, i) => String(item.title || item.heading || targetSections[i]?.heading || tr('Módulo {number}', { number: i + 1 }))
        )
        const envPrompt = buildDocumentEnvelopePrompt({
          toolId: opts.toolId,
          templateName: isBrandMode ? `${template.name} (User Letterhead)` : template.name,
          outlineTitle: typeof parsedOutline?.title === 'string' ? parsedOutline.title : undefined,
          outlineSubtitle: typeof parsedOutline?.subtitle === 'string' ? parsedOutline.subtitle : undefined,
          chapterTitles,
          instructions: effectiveInstructions,
          contextBlocks: ragRes.contextText
        })
        const envRes = await this.llm
          .completeStructured({
            system: systemPrompt,
            user: envPrompt,
            schema: OPEN_OBJECT_SCHEMA,
            locale
          })
          .catch(() => null)

        const rawCombined: Record<string, any> = {
          ...(envRes?.data || { title: parsedOutline?.title || effectiveInstructions }),
          ...(opts.toolId === 'apostila' ? { chapters: draftedItems } : { sections: draftedItems })
        }
        structuredData = enforceSlotConstraints(rawCombined, template.slots, locale).sanitized
      }
    }

    if (!structuredData) {
      reportProgress('drafting', 58, tr('Redigindo conteúdo estruturado e validando schema...'))
      const fillPrompt = buildSlotFillPrompt({
        toolId: opts.toolId,
        templateName: isBrandMode ? `${template.name} (User Letterhead)` : template.name,
        styleGuide: `${template.styleGuideForAgent}${brandNote}`,
        slots: template.slots,
        contextBlocks: ragRes.contextText,
        instructions: effectiveInstructions,
        outlineJson,
        targetSizeHint,
        speakerCount,
        aspectRatio: videoAspectRatio
      })

      checkCancelled()
      const structuredRes = await this.llm.completeStructured({
        system: systemPrompt,
        user: fillPrompt,
        schema: OPEN_OBJECT_SCHEMA,
        slots: template.slots,
        locale
      })

      checkCancelled()
      structuredData = structuredRes.data
      modelUsed = structuredRes.model
      providerUsed = structuredRes.provider
    }

    // Editorial reviewer pass: catch shallow modules (e.g. 1-paragraph chapters with no blocks/exercises)
    if (opts.toolId === 'apostila' && Array.isArray(structuredData.chapters)) {
      const hasShallowChapter = structuredData.chapters.some((ch: any) => {
        const secs = Array.isArray(ch?.sections) ? ch.sections : []
        const hasRichBlock = secs.some(
          (s: any) => s?.table || s?.comparison || s?.timeline?.length || s?.checklist?.length || s?.example || s?.callout
        )
        const totalChars =
          String(ch?.summary || ch?.body || ch?.content || '').length +
          secs.reduce((acc: number, s: any) => acc + String(s?.body || s?.content || s?.text || '').length, 0)
        const hasExercises = Array.isArray(ch?.exercises) && ch.exercises.length > 0
        return totalChars < 320 && !hasRichBlock && !hasExercises
      })
      if (structuredData.chapters.length < 2 || hasShallowChapter) {
        reportProgress('reviewing', 68, tr('Revisando qualidade editorial e profundidade do material...'))
        const expandPrompt = buildRefinePrompt({
          currentJson: JSON.stringify(structuredData),
          instruction:
            structuredData.chapters.length < 2
              ? 'Expand "chapters" into 3 to 4 complete, in-depth modules covering the core topics of the subject (keep any useful existing module and add new modules with applied theory, concrete examples, visual blocks like table/comparison/checklist, and at least 2 commented exercises per module). Write in the target document language.'
              : 'Review and enrich every shallow chapter in "chapters": ensure each module has 2 to 3 substantive sections with real explanations, at least one concrete example or visual block (table, comparison, timeline, or checklist), and 2 to 3 commented exercises. Keep all factual grounding intact and write in the target document language.',
          contextBlocks: ragRes.contextText,
          targetSizeHint
        })
        const expandedRes = await this.llm
          .completeStructured({
            system: systemPrompt,
            user: expandPrompt,
            schema: OPEN_OBJECT_SCHEMA,
            slots: template.slots,
            locale
          })
          .catch(() => null)
        if (expandedRes?.data && Array.isArray(expandedRes.data.chapters) && expandedRes.data.chapters.length >= structuredData.chapters.length) {
          Object.assign(structuredData, expandedRes.data)
        }
      }
    }

    if (opts.toolId === 'video') {
      const initialScenes = Array.isArray(structuredData.scenes) ? structuredData.scenes : []
      if (initialScenes.length < 4) {
        reportProgress('reviewing', 68, tr('Ampliando o storyboard do vídeo...'))
        const expandPrompt = buildRefinePrompt({
          currentJson: JSON.stringify(structuredData),
          instruction:
            'Expand "scenes" into 5 to 7 distinct scenes (minimum 4). Keep the first scene as "TitleHeroScene", vary the other components, keep each narration between 15 and 30 spoken words, cover different ideas grounded in the sources, and end with SummaryTakeawaysScene. Return the complete JSON with the same schema and citations.',
          contextBlocks: ragRes.contextText,
          targetSizeHint
        })
        const expandedRes = await this.llm
          .completeStructured({
            system: systemPrompt,
            user: expandPrompt,
            schema: OPEN_OBJECT_SCHEMA,
            slots: template.slots,
            locale
          })
          .catch(() => null)
        if (
          expandedRes?.data &&
          Array.isArray(expandedRes.data.scenes) &&
          expandedRes.data.scenes.length > initialScenes.length
        ) {
          structuredData = { ...structuredData, ...expandedRes.data }
          modelUsed = expandedRes.model
          providerUsed = expandedRes.provider
        }
      }
      const ensured = ensureVideoStoryboard({
        structuredData,
        title: String(structuredData.title || effectiveInstructions || template.name),
        chunks: ragRes.chunks,
        fallbackText: effectiveInstructions
      })
      structuredData.scenes = ensured.scenes.map((scene: any) =>
        scene && typeof scene === 'object'
          ? {
              ...scene,
              narration: stripNarratorVocatives(scene.narration),
              ...(typeof scene.heading === 'string'
                ? { heading: stripNarratorVocatives(scene.heading) }
                : {})
            }
          : scene
      )
      structuredData.aspectRatio = videoAspectRatio || '16:9'
    }

    if (opts.toolId === 'podcast' && Array.isArray(structuredData.turns)) {
      structuredData.turns = structuredData.turns.map((turn: any) =>
        turn && typeof turn === 'object'
          ? { ...turn, text: stripNarratorVocatives(turn.text) }
          : turn
      )
    }

    const citations: CitationRef[] = reconcileCitations(structuredData.citations, ragRes.chunks, groundingMode)
    structuredData.citations = citations

    reportProgress('rendering', 75, tr('Renderizando artefato final e pré-visualizações...'))
    const artifactId = `art-${randomUUID().slice(0, 8)}`
    const rendered = await this.renderArtifactOutputs({
      artifactId,
      projectId: opts.projectId,
      versionNumber: 1,
      toolId: opts.toolId,
      templateId: template.id,
      tokens,
      structuredData,
      brandKit,
      letterheadFileBase64: opts.letterheadFileBase64,
      letterheadFileName: opts.letterheadFileName,
      options: opts.options,
      locale
    })

    reportProgress('visual_qa', 92, tr('Executando checagem de qualidade visual automática...'))
    const now = Date.now()
    const title = String(
      structuredData.title ||
      structuredData.documentTitle ||
      structuredData.documentNumber ||
      structuredData.deckTitle ||
      structuredData.rootLabel ||
      structuredData.workbookTitle ||
      structuredData.fullName ||
      template.name
    )

    const storedPreviewSvgs = compactPreviewSvgsForStorage(rendered.previewSvgs)
    const artifact: ArtifactRecord = {
      id: artifactId,
      projectId: opts.projectId,
      toolId: opts.toolId,
      templateId: template.id,
      title,
      summary: `${template.name} • ${tr('{count} citações', { count: citations.length })}`,
      status: 'ready',
      currentVersion: 1,
      groundingMode,
      providerUsed,
      modelUsed,
      structuredData,
      citations,
      previewSvgs: storedPreviewSvgs,
      exportFiles: rendered.exportFiles,
      qaReport: rendered.qaReport,
      createdAt: now,
      updatedAt: now
    }

    const versionRecord: ArtifactVersionRecord = {
      id: `${artifactId}-v1`,
      artifactId,
      versionNumber: 1,
      instruction: opts.instructions || tr('Geração inicial'),
      structuredData,
      citations,
      previewSvgs: storedPreviewSvgs,
      exportFiles: rendered.exportFiles,
      qaReport: rendered.qaReport,
      createdAt: now
    }

    checkCancelled()
    await this.bridge.collections.upsert('artifacts', artifact as unknown as Record<string, unknown>)
    await this.bridge.collections.upsert('artifact_versions', versionRecord as unknown as Record<string, unknown>)

    // Auto-title placeholder project using the LLM-generated artifact title
    if (
      project &&
      !project.titleLocked &&
      title &&
      isUntitledProject(project.name, locale)
    ) {
      const updatedProject: ProjectRecord = {
        ...project,
        name: title.slice(0, 64),
        updatedAt: now
      }
      await this.bridge.collections.upsert('projects', updatedProject as unknown as Record<string, unknown>)
    }
    if (opts.requestId) {
      this.completedByRequestId.set(opts.requestId, artifact)
      if (this.completedByRequestId.size > 30) {
        const oldestKey = this.completedByRequestId.keys().next().value
        if (oldestKey) this.completedByRequestId.delete(oldestKey)
      }
    }
    reportProgress('done', 100, tr('Artefato pronto!'))
    return artifact
  }

  private async renderArtifactOutputs(opts: {
    artifactId: string
    projectId?: string
    versionNumber: number
    toolId: ToolId
    templateId: string
    tokens: any
    structuredData: Record<string, any>
    brandKit?: BrandKit | null
    letterheadFileBase64?: string
    letterheadFileName?: string
    options?: Record<string, any>
    locale?: DocsLocale
  }): Promise<{
    previewSvgs: string[]
    exportFiles: Partial<Record<ExportFormat, string>>
    qaReport: any
  }> {
    const locale = normalizeLocale(opts.locale)
    const tr = (text: string, vars?: Record<string, string | number>) => translateCore(locale, text, vars)
    const baseDir = `artifacts/${opts.artifactId}/v${opts.versionNumber}`
    const exportFiles: Partial<Record<ExportFormat, string>> = {}

    if (opts.toolId === 'letterhead' && opts.letterheadFileBase64) {
      const tplBuf = decodeBase64WithLimit(
        opts.letterheadFileBase64,
        LETTERHEAD_MAX_FILE_BYTES,
        tr('Arquivo de timbrado acima do limite de tamanho permitido.')
      )
      const isPdf = (opts.letterheadFileName || '').toLowerCase().endsWith('.pdf')
      if (isPdf) {
        const analysis = await analyzeLetterheadFile(opts.letterheadFileName || 'letterhead.pdf', tplBuf)
        const pdfRes = await fillPdfLetterhead({
          templateBuffer: tplBuf,
          documentTitle: opts.structuredData.documentTitle,
          fields: opts.structuredData.fields,
          paragraphs: Array.isArray(opts.structuredData.paragraphs) ? opts.structuredData.paragraphs : [],
          signatureBlock: opts.structuredData.signatureBlock,
          safeZone: analysis.safeZone,
          locale
        })
        const pdfPath = `${baseDir}/${tr('timbrado-preenchido')}.pdf`
        await this.bridge.sessionFiles.write(pdfPath, pdfRes.buffer)
        exportFiles.pdf = pdfPath
        return { previewSvgs: pdfRes.previewSvgs, exportFiles, qaReport: pdfRes.qaReport }
      }
      const docxRes = fillDocxLetterhead({
        templateBuffer: tplBuf,
        documentTitle: opts.structuredData.documentTitle,
        fields: opts.structuredData.fields,
        paragraphs: Array.isArray(opts.structuredData.paragraphs) ? opts.structuredData.paragraphs : [],
        signatureBlock: opts.structuredData.signatureBlock,
        locale
      })
      const docxPath = `${baseDir}/${tr('timbrado-preenchido')}.docx`
      await this.bridge.sessionFiles.write(docxPath, docxRes.buffer)
      exportFiles.docx = docxPath
      const fallbackPdf = await renderDocxAndPdf({
        toolId: 'oficio',
        template: localizeTemplate(templateRegistry.getById(opts.templateId) || templateRegistry.getDefaultForTool('oficio'), locale),
        tokens: opts.tokens,
        data: opts.structuredData,
        brandKit: opts.brandKit,
        locale: opts.locale
      })
      const pdfPath = `${baseDir}/${tr('timbrado-preenchido')}.pdf`
      await this.bridge.sessionFiles.write(pdfPath, fallbackPdf.pdfBuffer)
      exportFiles.pdf = pdfPath
      return { previewSvgs: fallbackPdf.previewSvgs, exportFiles, qaReport: fallbackPdf.qaReport }
    }

    if (opts.toolId === 'pptx') {
      const pptxTpl = localizeTemplate(templateRegistry.getById(opts.templateId) || templateRegistry.getDefaultForTool('pptx'), locale)
      const caps = await this.llm.getCapabilities().catch(() => ({ visionSupported: false }))
      const res = await renderPptxAndPdf({
        tokens: opts.tokens,
        data: opts.structuredData,
        brandKit: opts.brandKit,
        layoutPreset: pptxTpl.layoutPreset,
        locale: opts.locale,
        selectBestImage: caps.visionSupported
          ? async ({ slideTitle, imageQuery, candidates, allowFallbackPick }) => {
              const evaluated = await Promise.all(
                candidates.slice(0, 3).map(async (c) => {
                  const ans = await this.llm
                    .analyzeImage({
                      imageBase64: c.dataUrl,
                      prompt:
                        `Slide title: "${slideTitle}". Search query: "${imageQuery}". ` +
                        `Is this image clean, relevant, and appropriate as an illustration for this slide (no distracting watermarks or unrelated content)? ` +
                        `Reply ONLY with "YES <score 6-10>" or "NO <score 1-5>".`,
                      maxTokens: 20
                    })
                    .catch(() => ({ text: '', visionAvailable: false }))
                  if (!ans.visionAvailable) return { dataUrl: c.dataUrl, accepted: true, score: 6 }
                  const mYes = /^\s*YES(?:\s+(\d+(?:\.\d+)?))?/i.exec(ans.text || '')
                  if (mYes) return { dataUrl: c.dataUrl, accepted: true, score: Number(mYes[1] || 7) }
                  const mNo = /^\s*NO(?:\s+(\d+(?:\.\d+)?))?/i.exec(ans.text || '')
                  return { dataUrl: c.dataUrl, accepted: false, score: Number(mNo?.[1] || 2) }
                })
              )
              const accepted = evaluated.filter((e) => e.accepted).sort((a, b) => b.score - a.score)
              if (accepted.length > 0) return accepted[0].dataUrl
              if (allowFallbackPick && evaluated.length > 0) {
                const bestAny = [...evaluated].sort((a, b) => b.score - a.score)
                return bestAny[0].dataUrl
              }
              return null
            }
          : undefined
      })
      await this.bridge.sessionFiles.write(`${baseDir}/${tr('apresentacao')}.pptx`, res.pptxBuffer)
      await this.bridge.sessionFiles.write(`${baseDir}/${tr('apresentacao')}.pdf`, res.pdfBuffer)
      exportFiles.pptx = `${baseDir}/${tr('apresentacao')}.pptx`
      exportFiles.pdf = `${baseDir}/${tr('apresentacao')}.pdf`
      return { previewSvgs: res.previewSvgs, exportFiles, qaReport: res.qaReport }
    }

    if (opts.toolId === 'podcast') {
      const res = await renderPodcastArtifact({
        bridge: this.bridge,
        projectId: opts.projectId,
        title: String(opts.structuredData.title || 'Podcast MomAI Docs'),
        turns: Array.isArray(opts.structuredData.turns) ? opts.structuredData.turns : [],
        voiceA: opts.options?.voiceA,
        voiceB: opts.options?.voiceB,
        locale: opts.locale
      })
      await this.bridge.sessionFiles.write(`${baseDir}/podcast.mp3`, res.mp3Buffer)
      await this.bridge.sessionFiles.write(`${baseDir}/podcast.wav`, res.wavBuffer)
      if (opts.options?.includeSubtitles !== false) {
        await this.bridge.sessionFiles.write(`${baseDir}/podcast.srt`, res.srtText)
        exportFiles.srt = `${baseDir}/podcast.srt`
      }
      await this.bridge.sessionFiles.write(`${baseDir}/${tr('transcricao')}.md`, res.transcriptMarkdown)
      exportFiles.mp3 = `${baseDir}/podcast.mp3`
      exportFiles.wav = `${baseDir}/podcast.wav`
      exportFiles.md = `${baseDir}/${tr('transcricao')}.md`
      return {
        previewSvgs: [],
        exportFiles,
        qaReport: { passed: true, checkedAt: Date.now(), pagesOrSlidesChecked: 1, issues: [], repairsApplied: 0 }
      }
    }

    if (opts.toolId === 'video') {
      const ratio = opts.structuredData.aspectRatio === '9:16' ? '9:16' : '16:9'
      const includeSubtitles =
        opts.options?.includeSubtitles === true || opts.structuredData.includeSubtitles === true
      const videoTpl = localizeTemplate(templateRegistry.getById(opts.templateId) || templateRegistry.getDefaultForTool('video'), locale)
      const res = await renderVideoArtifact({
        title: String(opts.structuredData.title || tr('Vídeo MomAI Docs')),
        aspectRatio: ratio,
        scenes: Array.isArray(opts.structuredData.scenes) ? opts.structuredData.scenes : [],
        tokens: opts.tokens,
        layoutPreset: videoTpl.layoutPreset,
        voice: opts.options?.voice,
        voiceB: opts.options?.speakerCount === 2 ? opts.options?.voiceB : undefined,
        speakerCount: opts.options?.speakerCount === 2 ? 2 : 1,
        includeSubtitles,
        subtitleStyle:
          opts.structuredData.subtitleStyle && typeof opts.structuredData.subtitleStyle === 'object'
            ? opts.structuredData.subtitleStyle
            : undefined,
        attachments: Array.isArray(opts.options?.attachments) ? opts.options.attachments : undefined,
        locale: opts.locale
      })
      if (res.mp4Buffer) {
        await this.bridge.sessionFiles.write(`${baseDir}/video.mp4`, res.mp4Buffer)
        exportFiles.mp4 = `${baseDir}/video.mp4`
      }
      if (res.mp3Buffer) {
        await this.bridge.sessionFiles.write(`${baseDir}/audio.mp3`, res.mp3Buffer)
        exportFiles.mp3 = `${baseDir}/audio.mp3`
      }
      if (includeSubtitles) {
        await this.bridge.sessionFiles.write(`${baseDir}/${tr('legendas')}.srt`, res.srtText)
        exportFiles.srt = `${baseDir}/${tr('legendas')}.srt`
      }
      return { previewSvgs: res.previewSvgs, exportFiles, qaReport: res.qaReport }
    }

    if (opts.toolId === 'xlsx') {
      const xlsxRes = renderXlsxWorkbookWithReport({
        workbookTitle:
          typeof opts.structuredData.workbookTitle === 'string'
            ? opts.structuredData.workbookTitle
            : typeof opts.structuredData.title === 'string'
              ? opts.structuredData.title
              : undefined,
        subtitle: typeof opts.structuredData.subtitle === 'string' ? opts.structuredData.subtitle : undefined,
        showTitleBanner:
          typeof opts.structuredData.showTitleBanner === 'boolean'
            ? opts.structuredData.showTitleBanner
            : undefined,
        themeOverrides:
          opts.structuredData.themeOverrides && typeof opts.structuredData.themeOverrides === 'object'
            ? opts.structuredData.themeOverrides
            : undefined,
        sheets: Array.isArray(opts.structuredData.sheets) ? opts.structuredData.sheets : [],
        tokens: opts.tokens,
        locale
      })
      await this.bridge.sessionFiles.write(`${baseDir}/${tr('planilha')}.xlsx`, xlsxRes.buffer)
      exportFiles.xlsx = `${baseDir}/${tr('planilha')}.xlsx`
      return {
        previewSvgs: xlsxRes.previewSvgs,
        exportFiles,
        qaReport: xlsxRes.qaReport
      }
    }

    if (opts.toolId === 'mindmap') {
      const res = renderMindMapOrTimelineSvg({
        rootLabel: String(opts.structuredData.rootLabel || tr('Mapa Mental')),
        mode: opts.structuredData.mode === 'timeline' ? 'timeline' : 'mindmap',
        nodes: Array.isArray(opts.structuredData.nodes) ? opts.structuredData.nodes : [],
        tokens: opts.tokens,
        locale
      })
      await this.bridge.sessionFiles.write(`${baseDir}/${tr('diagrama')}.svg`, res.svg)
      exportFiles.svg = `${baseDir}/${tr('diagrama')}.svg`
      try {
        const pngBuf = await renderSvgToPng(res.svg)
        await this.bridge.sessionFiles.write(`${baseDir}/${tr('diagrama')}.png`, pngBuf)
        exportFiles.png = `${baseDir}/${tr('diagrama')}.png`
        const jpgBuf = await renderPngToJpg(pngBuf)
        if (jpgBuf) {
          await this.bridge.sessionFiles.write(`${baseDir}/${tr('diagrama')}.jpg`, jpgBuf)
          exportFiles.jpg = `${baseDir}/${tr('diagrama')}.jpg`
        }
      } catch {
        // Keep SVG export even if PNG/JPG rasterization fails
      }
      return { previewSvgs: [res.svg], exportFiles, qaReport: res.qaReport }
    }

    if (opts.toolId === 'flashcards') {
      const exp = exportFlashcardsCsvAndAnki({
        deckTitle: String(opts.structuredData.deckTitle || 'Quiz'),
        cards: Array.isArray(opts.structuredData.cards) ? opts.structuredData.cards : [],
        locale
      })
      await this.bridge.sessionFiles.write(`${baseDir}/quiz.csv`, exp.csvText)
      await this.bridge.sessionFiles.write(`${baseDir}/quiz-anki.txt`, exp.ankiTsvText)
      exportFiles.csv = `${baseDir}/quiz.csv`
      exportFiles.anki = `${baseDir}/quiz-anki.txt`
      return {
        previewSvgs: [],
        exportFiles,
        qaReport: { passed: true, checkedAt: Date.now(), pagesOrSlidesChecked: 1, issues: [], repairsApplied: 0 }
      }
    }

    const docRes = await renderDocxAndPdf({
      toolId: opts.toolId,
      template: localizeTemplate(templateRegistry.getById(opts.templateId) || templateRegistry.getDefaultForTool(opts.toolId), locale),
      tokens: opts.tokens,
      data: opts.structuredData,
      brandKit: opts.brandKit,
      attachments: Array.isArray(opts.options?.attachments) ? opts.options.attachments : undefined,
      locale: opts.locale
    })
    await this.bridge.sessionFiles.write(`${baseDir}/${tr('documento')}.docx`, docRes.docxBuffer)
    await this.bridge.sessionFiles.write(`${baseDir}/${tr('documento')}.pdf`, docRes.pdfBuffer)
    exportFiles.docx = `${baseDir}/${tr('documento')}.docx`
    exportFiles.pdf = `${baseDir}/${tr('documento')}.pdf`
    return { previewSvgs: docRes.previewSvgs, exportFiles, qaReport: docRes.qaReport }
  }

  async refineArtifact(opts: {
    artifactId: string
    instruction?: string
    targetSectionOrSlide?: string
    revertToVersion?: number
    targetSizeHint?: string
    locale?: DocsLocale
  }): Promise<ArtifactRecord> {
    const locale = normalizeLocale(opts.locale)
    const found = (await this.bridge.collections.list('artifacts', {
      where: { id: opts.artifactId },
      limit: 1
    })) as ArtifactRecord[]
    const current = found[0]
    if (!current) throw new Error(translateCore(locale, 'Artefato não encontrado.'))

    if (typeof opts.revertToVersion === 'number') {
      const versions = (await this.bridge.collections.list('artifact_versions', {
        where: { artifactId: opts.artifactId, versionNumber: opts.revertToVersion },
        limit: 1
      })) as ArtifactVersionRecord[]
      const target = versions[0]
      if (!target) throw new Error(translateCore(locale, 'Versão {version} não encontrada.', { version: opts.revertToVersion }))
      const reverted: ArtifactRecord = {
        ...current,
        currentVersion: target.versionNumber,
        structuredData: target.structuredData,
        citations: target.citations,
        previewSvgs: target.previewSvgs,
        exportFiles: target.exportFiles,
        qaReport: target.qaReport,
        updatedAt: Date.now()
      }
      await this.bridge.collections.upsert('artifacts', reverted as unknown as Record<string, unknown>)
      return reverted
    }

    if (!opts.instruction?.trim()) throw new Error(translateCore(locale, 'Informe uma instrução de refino.'))
    const ragRes = await this.rag.retrieve({
      projectId: current.projectId,
      query: opts.instruction,
      limit: 6,
      locale
    })
    const caps = await this.llm.getCapabilities()
    const system = buildGroundingSystemPrompt({
      groundingMode: current.groundingMode,
      locale,
      compact: this.llm.isCompactModel(caps),
      hasSources: ragRes.chunks.length > 0,
      toolId: current.toolId
    })
    const template = localizeTemplate(
      templateRegistry.getById(current.templateId) || templateRegistry.getDefaultForTool(current.toolId),
      locale
    )
    const refinedRes = await this.llm.completeStructured({
      system,
      user: buildRefinePrompt({
        currentJson: JSON.stringify(current.structuredData),
        instruction: opts.instruction,
        targetSectionOrSlide: opts.targetSectionOrSlide,
        contextBlocks: ragRes.contextText,
        targetSizeHint: opts.targetSizeHint,
        toolId: current.toolId,
        slots: template.slots
      }),
      schema: OPEN_OBJECT_SCHEMA,
      locale
    })

    const refinedCitations = reconcileCitations(refinedRes.data.citations, ragRes.chunks, current.groundingMode)
    const refinedData = { ...refinedRes.data, citations: refinedCitations }

    const nextVersion = current.currentVersion + 1
    const brandKit = await getBrandKitForProject(this.bridge, current.projectId, locale)
    const tokens = templateRegistry.applyBrandKit(template, brandKit)

    const rendered = await this.renderArtifactOutputs({
      artifactId: current.id,
      projectId: current.projectId,
      versionNumber: nextVersion,
      toolId: current.toolId,
      templateId: current.templateId,
      tokens,
      structuredData: refinedData,
      brandKit,
      locale
    })

    const storedRefinedSvgs = compactPreviewSvgsForStorage(rendered.previewSvgs)
    const updated: ArtifactRecord = {
      ...current,
      currentVersion: nextVersion,
      structuredData: refinedData,
      citations: refinedCitations,
      previewSvgs: storedRefinedSvgs,
      exportFiles: rendered.exportFiles,
      qaReport: rendered.qaReport,
      providerUsed: refinedRes.provider,
      modelUsed: refinedRes.model,
      updatedAt: Date.now()
    }
    const verRecord: ArtifactVersionRecord = {
      id: `${current.id}-v${nextVersion}`,
      artifactId: current.id,
      versionNumber: nextVersion,
      instruction: opts.instruction,
      structuredData: refinedData,
      citations: refinedCitations,
      previewSvgs: storedRefinedSvgs,
      exportFiles: rendered.exportFiles,
      qaReport: rendered.qaReport,
      createdAt: Date.now()
    }
    await this.bridge.collections.upsert('artifacts', updated as unknown as Record<string, unknown>)
    await this.bridge.collections.upsert('artifact_versions', verRecord as unknown as Record<string, unknown>)
    return updated
  }

  async exportProjectBundle(projectId: string, locale?: DocsLocale): Promise<{ fileName: string; base64: string }> {
    const resolvedLocale = normalizeLocale(locale)
    const projects = (await this.bridge.collections.list('projects', { where: { id: projectId }, limit: 1 })) as ProjectRecord[]
    if (!projects[0]) throw new Error(translateCore(resolvedLocale, 'Projeto não encontrado'))
    const sources = await this.listAllRows('sources', { projectId })
    const artifacts = await this.listAllRows('artifacts', { projectId })
    const chunks = await this.listAllRows('chunks', { projectId })
    const artifactVersions: any[] = []
    for (const artifact of artifacts) {
      if (!artifact?.id) continue
      const versions = await this.listAllRows('artifact_versions', { artifactId: artifact.id })
      artifactVersions.push(...versions)
    }
    const brandKit = await getBrandKitForProject(this.bridge, projectId, resolvedLocale)
    const manifest = {
      schema: BUNDLE_SCHEMA_V2,
      exportedAt: Date.now(),
      project: stripRowMeta(projects[0] as any),
      sources: sources.map(stripRowMeta),
      artifacts: artifacts.map(stripRowMeta),
      artifactVersions: artifactVersions.map(stripRowMeta),
      chunks: chunks.map(stripRowMeta),
      brandKit: brandKit ? stripRowMeta(brandKit as any) : null
    }
    const zipBytes = zipSync({ 'project.json': strToU8(JSON.stringify(manifest, null, 2)) }, { level: 6 })
    return {
      fileName: `${projects[0].name.replace(/[^a-zA-Z0-9_-]+/g, '_')}.momai-docs`,
      base64: Buffer.from(zipBytes).toString('base64')
    }
  }

  private remapExportFiles(
    raw: unknown,
    oldArtifactId: string,
    newArtifactId: string
  ): Partial<Record<ExportFormat, string>> {
    const out: Partial<Record<ExportFormat, string>> = {}
    if (!raw || typeof raw !== 'object') return out
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== 'string' || !value) continue
      const oldPrefix = `artifacts/${oldArtifactId}/`
      const nextPath = value.startsWith(oldPrefix)
        ? `artifacts/${newArtifactId}/${value.slice(oldPrefix.length)}`
        : value
      out[key as ExportFormat] = nextPath
    }
    return out
  }

  private remapCitationList(raw: unknown, sourceIdMap: Map<string, string>): CitationRef[] {
    if (!Array.isArray(raw)) return []
    const out: CitationRef[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const candidate = item as Record<string, unknown>
      const oldSourceId = typeof candidate.sourceId === 'string' ? candidate.sourceId : ''
      const mappedSourceId = sourceIdMap.get(oldSourceId)
      if (!mappedSourceId) continue
      const citation: CitationRef = {
        sourceId: mappedSourceId,
        sourceTitle: typeof candidate.sourceTitle === 'string' ? candidate.sourceTitle : '',
        locator: typeof candidate.locator === 'string' ? candidate.locator : ''
      }
      if (typeof candidate.snippet === 'string') citation.snippet = candidate.snippet
      out.push(citation)
    }
    return out
  }

  private remapStructuredDataCitations(raw: unknown, sourceIdMap: Map<string, string>): Record<string, any> {
    const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, any>) } : {}
    if (Array.isArray(base.citations)) {
      base.citations = this.remapCitationList(base.citations, sourceIdMap)
    }
    return base
  }

  async importProjectBundle(bundleBase64: string, locale?: DocsLocale): Promise<ProjectRecord> {
    const resolvedLocale = normalizeLocale(locale)
    const tr = (text: string, vars?: Record<string, string | number>) => translateCore(resolvedLocale, text, vars)
    const invalidMessage = tr('Pacote .momai-docs inválido.')
    if (typeof bundleBase64 !== 'string' || !bundleBase64.trim()) throw new Error(invalidMessage)

    let zipBytes: Buffer
    try {
      zipBytes = decodeBase64WithLimit(bundleBase64, MAX_BUNDLE_ZIP_BYTES, invalidMessage)
    } catch {
      throw new Error(invalidMessage)
    }

    let files: Record<string, Uint8Array>
    try {
      files = boundedUnzipSync(zipBytes, BUNDLE_ZIP_LIMITS, invalidMessage)
    } catch {
      throw new Error(invalidMessage)
    }
    if (!files['project.json']) throw new Error(invalidMessage)

    let rawParsed: unknown
    try {
      rawParsed = JSON.parse(strFromU8(files['project.json']))
    } catch {
      throw new Error(invalidMessage)
    }
    const schema =
      rawParsed && typeof rawParsed === 'object'
        ? (rawParsed as Record<string, unknown>).schema
        : undefined
    if (schema !== BUNDLE_SCHEMA_V1 && schema !== BUNDLE_SCHEMA_V2) {
      throw new Error(invalidMessage)
    }

    let bundle: any
    if (schema === BUNDLE_SCHEMA_V2) {
      const parsed = bundleV2Schema.safeParse(rawParsed)
      if (!parsed.success) throw new Error(invalidMessage)
      bundle = parsed.data
    } else {
      const parsed = bundleV1Schema.safeParse(rawParsed)
      if (!parsed.success) throw new Error(invalidMessage)
      bundle = parsed.data
    }

    const now = Date.now()
    const newProjectId = `proj-${randomUUID().slice(0, 8)}`
    const rawProject = stripRowMeta((bundle.project || {}) as Record<string, any>)

    let savedBrandKit: BrandKit | null = null
    if (bundle.brandKit) {
      const rawKit = stripRowMeta(bundle.brandKit as Record<string, any>)
      const defaults = createDefaultBrandKit(newProjectId, String(rawKit.institutionName || rawKit.name || ''), resolvedLocale)
      savedBrandKit = await saveBrandKit(this.bridge, {
        ...defaults,
        ...rawKit,
        id: `brand-${randomUUID().slice(0, 8)}`,
        projectId: newProjectId,
        name: typeof rawKit.name === 'string' && rawKit.name ? rawKit.name : defaults.name,
        institutionName:
          typeof rawKit.institutionName === 'string' ? rawKit.institutionName : defaults.institutionName,
        primaryColor: typeof rawKit.primaryColor === 'string' ? rawKit.primaryColor : '',
        secondaryColor: typeof rawKit.secondaryColor === 'string' ? rawKit.secondaryColor : '',
        accentColor: typeof rawKit.accentColor === 'string' ? rawKit.accentColor : '',
        headingFont: typeof rawKit.headingFont === 'string' ? rawKit.headingFont : '',
        bodyFont: typeof rawKit.bodyFont === 'string' ? rawKit.bodyFont : '',
        updatedAt: now
      })
    }

    const project: ProjectRecord = {
      ...(rawProject as any),
      id: newProjectId,
      name: typeof rawProject.name === 'string' && rawProject.name ? rawProject.name : defaultProjectName(resolvedLocale),
      description: typeof rawProject.description === 'string' ? rawProject.description : '',
      profile: (rawProject.profile as UserProfile) || 'general',
      groundingMode:
        rawProject.groundingMode === 'sources_plus_general' ? 'sources_plus_general' : 'sources_only',
      archived: Boolean(rawProject.archived),
      brandKitId: savedBrandKit ? savedBrandKit.id : null,
      createdAt: typeof rawProject.createdAt === 'number' ? rawProject.createdAt : now,
      updatedAt: now
    }

    // Remap source ids first so chunks/artifact citations can reference them.
    const sourceIdMap = new Map<string, string>()
    const sourceTitleMap = new Map<string, string>()
    const mappedSourcesBase: any[] = []
    for (const rawSource of Array.isArray(bundle.sources) ? bundle.sources : []) {
      const source = stripRowMeta(rawSource as Record<string, any>)
      const oldSourceId = String(source.id)
      const newSourceId = `src-${randomUUID().slice(0, 8)}`
      sourceIdMap.set(oldSourceId, newSourceId)
      sourceTitleMap.set(oldSourceId, String(source.title || ''))
      const extractedImages = Array.isArray(source.extractedImages)
        ? source.extractedImages.map((image: any) => {
            const nextImage = { ...(image || {}), sourceId: newSourceId }
            if (typeof nextImage.relativePath === 'string') {
              const oldSourcePrefix = `sources/${rawProject.id}/${oldSourceId}/`
              if (nextImage.relativePath.startsWith(oldSourcePrefix)) {
                nextImage.relativePath = `sources/${newProjectId}/${newSourceId}/${nextImage.relativePath.slice(oldSourcePrefix.length)}`
              }
            }
            return nextImage
          })
        : undefined
      mappedSourcesBase.push({
        ...source,
        id: newSourceId,
        projectId: newProjectId,
        kind: source.kind,
        title: String(source.title || ''),
        status: source.status || 'ready',
        pinned: Boolean(source.pinned),
        active: source.active !== false,
        contentHash: typeof source.contentHash === 'string' ? source.contentHash : '',
        totalChars: Number(source.totalChars || 0),
        totalChunks: Number(source.totalChunks || 0),
        summary: typeof source.summary === 'string' ? source.summary : '',
        ...(extractedImages ? { extractedImages } : {}),
        createdAt: typeof source.createdAt === 'number' ? source.createdAt : now,
        updatedAt: typeof source.updatedAt === 'number' ? source.updatedAt : now
      })
    }

    const chunkCountBySource = new Map<string, number>()
    const chunkIdSeen = new Set<string>()
    const mappedChunks: SourceChunkRecord[] = []
    for (const rawChunk of Array.isArray(bundle.chunks) ? bundle.chunks : []) {
      const chunk = stripRowMeta(rawChunk as Record<string, any>)
      const oldSourceId = String(chunk.sourceId || '')
      const newSourceId = sourceIdMap.get(oldSourceId)
      if (!newSourceId) continue
      const chunkIndex = Number.isFinite(Number(chunk.chunkIndex)) ? Number(chunk.chunkIndex) : 0
      let chunkId = `${newSourceId}#${chunkIndex}`
      if (chunkIdSeen.has(chunkId)) {
        let suffix = 1
        while (chunkIdSeen.has(`${chunkId}-${suffix}`)) suffix += 1
        chunkId = `${chunkId}-${suffix}`
      }
      chunkIdSeen.add(chunkId)
      mappedChunks.push({
        ...(chunk as any),
        id: chunkId,
        projectId: newProjectId,
        sourceId: newSourceId,
        sourceTitle:
          typeof chunk.sourceTitle === 'string' && chunk.sourceTitle
            ? chunk.sourceTitle
            : sourceTitleMap.get(oldSourceId) || '',
        chunkIndex,
        pageOrSlide: typeof chunk.pageOrSlide === 'string' ? chunk.pageOrSlide : '',
        sectionTitle: typeof chunk.sectionTitle === 'string' ? chunk.sectionTitle : '',
        text: String(chunk.text || ''),
        contentHash: typeof chunk.contentHash === 'string' ? chunk.contentHash : ''
      })
      chunkCountBySource.set(newSourceId, (chunkCountBySource.get(newSourceId) || 0) + 1)
    }
    for (const source of mappedSourcesBase) {
      source.totalChunks = chunkCountBySource.get(source.id) || 0
    }

    const artifactIdMap = new Map<string, string>()
    const mappedArtifacts: ArtifactRecord[] = []
    for (const rawArtifact of Array.isArray(bundle.artifacts) ? bundle.artifacts : []) {
      const artifact = stripRowMeta(rawArtifact as Record<string, any>)
      const oldArtifactId = String(artifact.id)
      const newArtifactId = `art-${randomUUID().slice(0, 8)}`
      artifactIdMap.set(oldArtifactId, newArtifactId)
      mappedArtifacts.push({
        id: newArtifactId,
        projectId: newProjectId,
        toolId: artifact.toolId as ToolId,
        templateId: typeof artifact.templateId === 'string' ? artifact.templateId : '',
        title: String(artifact.title || ''),
        summary: typeof artifact.summary === 'string' ? artifact.summary : '',
        status: artifact.status === 'draft' || artifact.status === 'error' ? artifact.status : 'ready',
        currentVersion: Number.isFinite(Number(artifact.currentVersion)) ? Number(artifact.currentVersion) : 1,
        groundingMode:
          artifact.groundingMode === 'sources_plus_general' ? 'sources_plus_general' : 'sources_only',
        providerUsed: typeof artifact.providerUsed === 'string' ? artifact.providerUsed : '',
        modelUsed: typeof artifact.modelUsed === 'string' ? artifact.modelUsed : '',
        structuredData: this.remapStructuredDataCitations(artifact.structuredData, sourceIdMap),
        citations: this.remapCitationList(artifact.citations, sourceIdMap),
        previewSvgs: Array.isArray(artifact.previewSvgs) ? artifact.previewSvgs.map(String) : [],
        exportFiles: this.remapExportFiles(artifact.exportFiles, oldArtifactId, newArtifactId),
        qaReport:
          artifact.qaReport || {
            passed: true,
            checkedAt: now,
            pagesOrSlidesChecked: 1,
            issues: [],
            repairsApplied: 0
          },
        createdAt: typeof artifact.createdAt === 'number' ? artifact.createdAt : now,
        updatedAt: now
      })
    }

    const mappedVersions: ArtifactVersionRecord[] = []
    const versionIdSeen = new Set<string>()
    for (const rawVersion of Array.isArray(bundle.artifactVersions) ? bundle.artifactVersions : []) {
      const version = stripRowMeta(rawVersion as Record<string, any>)
      const oldArtifactId = String(version.artifactId || '')
      const newArtifactId = artifactIdMap.get(oldArtifactId)
      if (!newArtifactId) continue
      const versionNumber = Number.isFinite(Number(version.versionNumber))
        ? Number(version.versionNumber)
        : 1
      let versionId = `${newArtifactId}-v${versionNumber}`
      if (versionIdSeen.has(versionId)) {
        let suffix = 1
        while (versionIdSeen.has(`${versionId}-${suffix}`)) suffix += 1
        versionId = `${versionId}-${suffix}`
      }
      versionIdSeen.add(versionId)
      mappedVersions.push({
        id: versionId,
        artifactId: newArtifactId,
        versionNumber,
        instruction: typeof version.instruction === 'string' ? version.instruction : undefined,
        structuredData: this.remapStructuredDataCitations(version.structuredData, sourceIdMap),
        citations: this.remapCitationList(version.citations, sourceIdMap),
        previewSvgs: Array.isArray(version.previewSvgs) ? version.previewSvgs.map(String) : [],
        exportFiles: this.remapExportFiles(version.exportFiles, oldArtifactId, newArtifactId),
        qaReport:
          version.qaReport || {
            passed: true,
            checkedAt: now,
            pagesOrSlidesChecked: 1,
            issues: [],
            repairsApplied: 0
          },
        createdAt: typeof version.createdAt === 'number' ? version.createdAt : now
      })
    }

    await this.bridge.collections.upsert('projects', project as unknown as Record<string, unknown>)
    for (const source of mappedSourcesBase) {
      await this.bridge.collections.upsert('sources', source as Record<string, unknown>)
    }
    if (mappedChunks.length > 0) {
      await upsertManyBatched(
        this.bridge,
        'chunks',
        mappedChunks as unknown as Array<Record<string, unknown>>
      )
    }
    for (const artifact of mappedArtifacts) {
      await this.bridge.collections.upsert('artifacts', artifact as unknown as Record<string, unknown>)
    }
    for (const version of mappedVersions) {
      await this.bridge.collections.upsert('artifact_versions', version as unknown as Record<string, unknown>)
    }
    return project
  }
}
