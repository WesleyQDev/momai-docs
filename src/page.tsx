import React, { useEffect, useMemo, useRef, useState } from 'react'
import sdk, { ContextMenu } from 'momai:sdk'
import { isUntitledProject } from './core/i18n'
import { resolveLocale, translate, type DocsLocale } from './ui/i18n'
import { DOCS_LAYOUT_CSS } from './ui/shared/docs-layout-css'
import { ModelCard } from './ui/shared/ModelCard'
import { StyleCarouselSelector } from './ui/shared/StyleCarouselSelector'
import { QuizPlayer } from './ui/shared/QuizPlayer'
import {
  BrandKitModal,
  type LetterheadAnalysisSummary
} from './ui/shared/BrandKitModal'
import { buildTemplatePreviewPages } from './ui/shared/template-preview-svg'
import {
  getToolSizeConfig,
  PROFILE_EMOJIS,
  resolveTargetSizeHint,
  TOOL_CATALOG as TOOL_CATALOG_BASE,
  TOOL_CATEGORIES,
  type ToolCategoryId,
  type ToolSpec
} from './ui/shared/tool-catalog'
import { ModalShell, hasOpenModal } from './ui/shared/ModalShell'
import { resolveOverlayRoot } from './ui/shared/overlay-root'
import { sanitizeSvgMarkup } from './ui/shared/safe-svg'
import { decodeBase64ToBlob } from './ui/shared/base64'
import { unwrapApiResponse } from './ui/shared/api-response'
import {
  isProviderConfigured,
  resolveLlmKeyEntry,
  shouldFetchDynamicModels
} from './ui/shared/llm-provider-config'
import {
  FILE_INTAKE_POLICIES,
  formatFileIntakeError,
  validateFileForIntake
} from './ui/shared/file-intake'
import {
  ACTIVE_GENERATIONS_STORAGE_KEY,
  activeGenerationsForProject,
  latestActiveGenerationForProject,
  readActiveGenerations,
  removeActiveGeneration,
  writeActiveGeneration
} from './ui/shared/active-generations'
import { ErrorBoundary } from './ui/shared/ErrorBoundary'
import {
  createOptimisticSource,
  isPendingSourceStatus,
  mergeRefreshedSources,
  mergeSavedSource,
  removeOptimisticSource
} from './ui/shared/source-state'
import { ChatMarkdown } from './ui/ChatMarkdown'
import { AutocompleteTextarea, useAutocomplete } from './ui/useAutocomplete'
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconDownload,
  IconFileText,
  IconGlobe,
  IconMic,
  IconMoreVertical,
  IconPanelLeft,
  IconPaperclip,
  IconPlus,
  IconSend,
  IconSparkles,
  IconTrash,
  IconUpload,
  IconX
} from './ui/icons'

const EXT_ID = 'momai-docs'
const BOOTSTRAP_CACHE_KEY = 'momai-docs:bootstrap-cache:v1'

interface BootstrapCache {
  locale?: DocsLocale
  projects?: any[]
  templates?: any[]
  llmProviders?: Array<{ id: string; name: string; models: Array<{ id: string; label: string }> }>
  voices?: any[]
}

function readBootstrapCache(): BootstrapCache | null {
  try {
    const raw = localStorage.getItem(BOOTSTRAP_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeBootstrapCache(patch: Partial<BootstrapCache>) {
  try {
    const cur = readBootstrapCache() || {}
    const locale = resolveLocale(sdk.i18n?.getLocale?.())
    localStorage.setItem(BOOTSTRAP_CACHE_KEY, JSON.stringify({ ...cur, ...patch, locale }))
  } catch { }
}

interface ProjectDataCacheEntry {
  sources: any[]
  artifacts: any[]
}

function readProjectCache(projectId: string): ProjectDataCacheEntry | null {
  try {
    const raw = sessionStorage.getItem(`momai-docs:proj:${projectId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed && Array.isArray(parsed.sources) && Array.isArray(parsed.artifacts)) {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

function writeProjectCache(projectId: string, data: ProjectDataCacheEntry) {
  try {
    sessionStorage.setItem(`momai-docs:proj:${projectId}`, JSON.stringify(data))
  } catch { }
}

type StudioView = 'projects' | 'models' | 'template_detail' | 'workspace' | 'generating' | 'export'
type ModalKind = 'none' | 'queue' | 'new_project' | 'rename_project' | 'discover' | 'add_link' | 'generate_config'

interface ConfirmActionState {
  kind: 'project' | 'bulk_projects' | 'artifact' | 'source'
  projectId?: string
  projectName?: string
  projectIds?: string[]
  artifact?: { id: string; title?: string }
  sourceId?: string
  sourceTitle?: string
}

interface ChatMessage {
  id?: string
  role: 'user' | 'assistant'
  text: string
  citations?: any[]
  streaming?: boolean
  stopped?: boolean
  query?: string
  attachments?: Array<{ name: string; isImage: boolean; base64?: string }>
  generation?: { requestId: string; toolId: string; label: string; emoji: string; artifactId?: string }
}

function generatingSteps(t: (text: string) => string): string[] {
  return [
    t('Lendo arquivos e fontes do projeto'),
    t('Extraindo trechos e citações-chave'),
    t('Aplicando normas e estrutura do modelo'),
    t('Redigindo o documento completo'),
    t('Revisando formatação e prévia visual')
  ]
}

function logUiError(scope: string, err: unknown) {
  try {
    console.error(`[momai-docs] ${scope}`, err)
  } catch {}
  try {
    sdk.log?.('error', `Momai Docs: ${scope}`, err)
  } catch {}
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error(translate(resolveLocale(sdk.i18n?.getLocale?.()), 'Falha ao ler arquivo')))
    reader.readAsDataURL(file)
  })
}

function formatRelativeDate(
  ts: number | string | undefined,
  locale: DocsLocale,
  t: (text: string, vars?: Record<string, string | number>) => string
): string {
  if (!ts) return t('agora')
  const d = typeof ts === 'number' ? ts : Date.parse(ts)
  if (!Number.isFinite(d)) return t('recente')
  const diffMin = Math.max(0, Math.round((Date.now() - d) / 60000))
  if (diffMin < 2) return t('agora')
  if (diffMin < 60) return t('há {n} min', { n: diffMin })
  const diffH = Math.round(diffMin / 60)
  if (diffH < 24) return t('há {n} h', { n: diffH })
  const diffD = Math.round(diffH / 24)
  if (diffD === 1) return t('ontem')
  if (diffD < 7) return t('há {n} d', { n: diffD })
  return new Date(d).toLocaleDateString(locale, { day: '2-digit', month: 'short' })
}

export default function MomaiDocsPage() {
  const [locale, setLocale] = useState<DocsLocale>(() => resolveLocale(sdk.i18n?.getLocale?.()))
  const [view, setView] = useState<StudioView>('projects')
  const homeScrollRef = useRef<HTMLElement | null>(null)
  // Set when the user asks for the home screen while a generation is being
  // watched, so the poll cannot drag them back to the result screen.
  const suppressGenerationAutoOpenRef = useRef(false)
  const [initialCache] = useState<BootstrapCache | null>(() => {
    const cached = readBootstrapCache()
    return cached?.locale === locale ? cached : null
  })
  const initialLocaleRef = useRef(locale)
  const currentLocaleRef = useRef(locale)
  currentLocaleRef.current = locale
  const [projects, setProjects] = useState<any[]>(() => initialCache?.projects || [])
  const [activeProject, setActiveProject] = useState<any | null>(null)
  const [sources, setSources] = useState<any[]>([])
  const sourcesRef = useRef<any[]>([])
  sourcesRef.current = sources
  const [suggestions, setSuggestions] = useState<any[]>([])
  const [artifacts, setArtifacts] = useState<any[]>([])
  const [activeArtifact, setActiveArtifact] = useState<any | null>(null)
  const [loadingProjectData, setLoadingProjectData] = useState(false)
  const projectCacheRef = useRef<Map<string, ProjectDataCacheEntry>>(new Map())
  const activeProjectIdRef = useRef<string | null>(null)
  const [templates, setTemplates] = useState<any[]>(() => initialCache?.templates || [])

  // Filters & workspace UI
  const [modelCategory, setModelCategory] = useState<ToolCategoryId | 'all'>('all')
  const [modelSearch, setModelSearch] = useState<string>('')
  const [selectedTool, setSelectedTool] = useState<string>('report')
  const [selectedTemplate, setSelectedTemplate] = useState<string>('')
  const [showAllStudioTools, setShowAllStudioTools] = useState(true)
  const [sourcesPopoverOpen, setSourcesPopoverOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarRecentLimit, setSidebarRecentLimit] = useState(8)
  const [sidebarSelectMode, setSidebarSelectMode] = useState(false)
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([])
  const [mobilePanel, setMobilePanel] = useState<'sources' | 'chat' | 'studio'>('chat')
  const [exportTab, setExportTab] = useState<'preview' | 'edit' | 'export'>('export')
  const [exportOptions, setExportOptions] = useState({
    coverAndToc: true,
    applyLetterhead: true,
    aiReviewedBadge: false
  })

  // Inputs & chat
  const [instructions, setInstructions] = useState('')
  const [targetSize, setTargetSize] = useState<string>('auto')
  const [customTargetSize, setCustomTargetSize] = useState<string>('')
  const [refineText, setRefineText] = useState('')
  const [refineTargetSize, setRefineTargetSize] = useState<string>('auto')
  const [refineCustomTargetSize, setRefineCustomTargetSize] = useState<string>('')

  useEffect(() => {
    setTargetSize('auto')
    setCustomTargetSize('')
  }, [selectedTool])

  useEffect(() => {
    setRefineTargetSize('auto')
    setRefineCustomTargetSize('')
  }, [activeArtifact?.id])
  const [chatQuery, setChatQuery] = useState('')
  const { addToHistory, syncFromMessages } = useAutocomplete()
  const [chatAttachments, setChatAttachments] = useState<
    Array<{ id: string; name: string; mimeType: string; base64: string; isImage: boolean }>
  >([])
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([])
  const chatMessagesRef = useRef<ChatMessage[]>([])
  const activeChatIdsRef = useRef<Set<string>>(new Set())
  const [chatBusy, setChatBusy] = useState(false)

  function applyChatMessages(
    updater: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])
  ) {
    const prev = chatMessagesRef.current
    const next = typeof updater === 'function' ? (updater as (p: ChatMessage[]) => ChatMessage[])(prev) : updater
    chatMessagesRef.current = next
    setChatMessages(next)
  }

  function syncChatBusy() {
    setChatBusy(activeChatIdsRef.current.size > 0)
  }

  function markSuggestionApproving(key: string, active: boolean) {
    const next = approvingSuggestionKeysRef.current
    if (active) next.add(key)
    else next.delete(key)
    setApprovingSuggestionKeys(Array.from(next))
  }

  useEffect(() => {
    syncFromMessages(chatMessages)
  }, [chatMessages, syncFromMessages])
  const [dragOver, setDragOver] = useState(false)
  const [configStep, setConfigStep] = useState<'sources' | 'config'>('config')
  const [inlineSourceUrl, setInlineSourceUrl] = useState('')
  const [inlineSourceText, setInlineSourceText] = useState('')
  const [inlineSourceMode, setInlineSourceMode] = useState<'none' | 'url' | 'text' | 'discover'>('none')

  // Host & system state
  const [llmProviders, setLlmProviders] = useState<
    Array<{ id: string; name: string; models: Array<{ id: string; label: string }> }>
  >(() => initialCache?.llmProviders || [])
  const [selectedLlmModel, setSelectedLlmModel] = useState<string>('')
  const [jobs, setJobs] = useState<any[]>([])
  const [generatingItems, setGeneratingItems] = useState<
    Array<{
      id: string
      projectId: string
      toolId: string
      label: string
      emoji: string
      status: 'running' | 'stopped'
      percent?: number
      stageDetail?: string
      payload: Record<string, any>
    }>
  >([])
  const cancelledGenIdsRef = useRef<Set<string>>(new Set())
  const stoppedChatIdsRef = useRef<Set<string>>(new Set())
  const [unseenArtifactIds, setUnseenArtifactIds] = useState<string[]>([])
  const [loading, setLoading] = useState(() => !initialCache)
  const [busyMessage, setBusyMessage] = useState<string | null>(null)
  const [refineBusy, setRefineBusy] = useState(false)
  const [discoverBusy, setDiscoverBusy] = useState(false)
  const [approvingSuggestionKeys, setApprovingSuggestionKeys] = useState<string[]>([])
  const approvingSuggestionKeysRef = useRef<Set<string>>(new Set())
  const [inlineSourceBusy, setInlineSourceBusy] = useState(false)
  const [addLinkBusy, setAddLinkBusy] = useState(false)
  const [renameArtifactBusy, setRenameArtifactBusy] = useState(false)
  const [genStep, setGenStep] = useState(0)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const [errorBannerExpanded, setErrorBannerExpanded] = useState(false)
  const [modal, setModal] = useState<ModalKind>('none')
  const [confirmDialog, setConfirmDialog] = useState<ConfirmActionState | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)

  // Modal & context menu fields
  const [projectContextMenu, setProjectContextMenu] = useState<{ x: number; y: number; project: any } | null>(null)
  const [artifactContextMenu, setArtifactContextMenu] = useState<{ x: number; y: number; artifact: any } | null>(null)
  const [renameArtifactTarget, setRenameArtifactTarget] = useState<{ id: string; title: string } | null>(null)
  const [renameProjectTarget, setRenameProjectTarget] = useState<{ id: string; name: string } | null>(null)
  const [discoverQuery, setDiscoverQuery] = useState('')
  const [newProjName, setNewProjName] = useState('')
  const [newProjProfile, setNewProjProfile] = useState('general')
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [addLinkKind, setAddLinkKind] = useState<'url' | 'youtube' | 'text'>('url')
  const [addLinkValue, setAddLinkValue] = useState('')
  const [letterheadFile, setLetterheadFile] = useState<{ name: string; base64: string } | null>(null)
  const [brandHeaderLogo, setBrandHeaderLogo] = useState<{ name: string; base64: string } | null>(null)
  const [brandFooterLogo, setBrandFooterLogo] = useState<{ name: string; base64: string } | null>(null)
  const [docAttachments, setDocAttachments] = useState<Array<{ id: string; name: string; base64: string }>>([])
  const [brandHeaderText, setBrandHeaderText] = useState('')
  const [brandFooterText, setBrandFooterText] = useState('')
  const [brandHeaderAlign, setBrandHeaderAlign] = useState<'left' | 'center' | 'right'>('right')
  const [brandFooterAlign, setBrandFooterAlign] = useState<'left' | 'center' | 'right'>('right')
  const [headerDropdownOpen, setHeaderDropdownOpen] = useState(false)
  const [footerDropdownOpen, setFooterDropdownOpen] = useState(false)
  const [logoDropdownOpen, setLogoDropdownOpen] = useState(false)
  const [logoSearchQuery, setLogoSearchQuery] = useState('')
  const [logoSearchResults, setLogoSearchResults] = useState<Array<{ title: string; dataUrl: string }>>([])
  const [logoSearching, setLogoSearching] = useState(false)
  const [logoTarget, setLogoTarget] = useState<'header' | 'footer'>('header')
  const [brandKit, setBrandKit] = useState<any>(null)
  const [brandModalMode, setBrandModalMode] = useState<'closed' | 'manage' | 'select_style'>('closed')
  const [letterheadAnalysis, setLetterheadAnalysis] = useState<LetterheadAnalysisSummary | null>(null)
  const [brandExtracting, setBrandExtracting] = useState(false)
  const loadProjectDataRef = useRef<(projectId: string) => Promise<void>>(async () => {})
  const genPollRef = useRef<number | null>(null)
  const genPollTokenRef = useRef(0)
  const mountedRef = useRef(true)
  // Mount-only bootstrap: React StrictMode double-invokes effects in
  // dev, so a second call must not repeat the provider/model burst.
  const bootstrapStartedRef = useRef(false)

  async function handleExtractBrandFromFile(file: File) {
    setLetterheadAnalysis(null)
    const intakeError = validateFileForIntake(file, FILE_INTAKE_POLICIES.brandDocument)
    if (intakeError) {
      const message = formatFileIntakeError(intakeError, t)
      setErrorBanner(message)
      throw new Error(message)
    }
    setBrandExtracting(true)
    try {
      const base64 = await fileToBase64(file)
      setLetterheadFile({ name: file.name, base64 })
      if (!activeProjectIdRef.current) return
      const res = await sdk.api.post(`/extensions/${EXT_ID}/brand-kits`, {
        action: 'extract',
        projectId: activeProjectIdRef.current,
        fileName: file.name,
        fileBase64: base64
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok) {
        if (parsed.data?.brandKit) setBrandKit(parsed.data.brandKit)
        setLetterheadAnalysis(parsed.data?.analysis || null)
      } else {
        const message = parsed.error || t('Falha ao ler arquivo')
        setErrorBanner(message)
        throw new Error(message)
      }
    } catch (err: any) {
      const message = err?.message || t('Falha ao ler arquivo')
      setErrorBanner(message)
      throw new Error(message)
    } finally {
      setBrandExtracting(false)
    }
  }

  function handleConfirmBrandDocument(selectBrandStyle: boolean) {
    if (selectBrandStyle) {
      setSelectedTemplate('__brand__')
    }
    setBrandModalMode('closed')
  }
  const [voices, setVoices] = useState<any[]>(() => initialCache?.voices || [])
  const [voiceA, setVoiceA] = useState('')
  const [voiceB, setVoiceB] = useState('')
  const [speakerCount, setSpeakerCount] = useState<1 | 2>(2)
  const [includeSubtitles, setIncludeSubtitles] = useState(false)

  useEffect(() => {
    setSpeakerCount(selectedTool === 'podcast' || selectedTool === 'video' ? 2 : 1)
  }, [selectedTool])
  const [previewPageIdx, setPreviewPageIdx] = useState(0)
  const [previewZoom, setPreviewZoom] = useState(1)
  const [selectedCell, setSelectedCell] = useState<{ row: number; col: number } | null>(null)
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null)
  const [videoPlaying, setVideoPlaying] = useState(false)
  const [videoLoading, setVideoLoading] = useState(false)
  const [videoRetryNonce, setVideoRetryNonce] = useState(0)
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null)
  const [audioLoading, setAudioLoading] = useState(false)
  const [audioRetryNonce, setAudioRetryNonce] = useState(0)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const creatingProjectRef = useRef(false)
  const chatAttachInputRef = useRef<HTMLInputElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    setVideoPlaying(false)
    if (!activeArtifact || activeArtifact.toolId !== 'video' || !activeArtifact.exportFiles?.mp4) {
      setVideoPreviewUrl(null)
      setVideoLoading(false)
      return
    }
    let cancelled = false
    let createdUrl: string | null = null
    setVideoLoading(true)
    void sdk.api
      .post(`/extensions/${EXT_ID}/export`, {
        artifactId: activeArtifact.id,
        format: 'mp4'
      })
      .then(async (res: any) => {
        if (cancelled) return
        const parsed = unwrapApiResponse(res)
        if (parsed.ok && parsed.data?.base64) {
          const blob = await decodeBase64ToBlob(parsed.data.base64, 'video/mp4')
          if (cancelled) return
          createdUrl = URL.createObjectURL(blob)
          setVideoPreviewUrl(createdUrl)
        } else {
          setVideoPreviewUrl(null)
        }
      })
      .catch(() => {
        if (!cancelled) setVideoPreviewUrl(null)
      })
      .finally(() => {
        if (!cancelled) setVideoLoading(false)
      })
    return () => {
      cancelled = true
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [activeArtifact?.id, activeArtifact?.currentVersion, activeArtifact?.exportFiles?.mp4, videoRetryNonce])

  useEffect(() => {
    const audioFmt = activeArtifact?.exportFiles?.mp3
      ? 'mp3'
      : activeArtifact?.exportFiles?.wav
        ? 'wav'
        : null
    if (!activeArtifact || activeArtifact.toolId !== 'podcast' || !audioFmt) {
      setAudioPreviewUrl(null)
      setAudioLoading(false)
      return
    }
    let cancelled = false
    let createdUrl: string | null = null
    setAudioLoading(true)
    void sdk.api
      .post(`/extensions/${EXT_ID}/export`, {
        artifactId: activeArtifact.id,
        format: audioFmt
      })
      .then(async (res: any) => {
        if (cancelled) return
        const parsed = unwrapApiResponse(res)
        if (parsed.ok && parsed.data?.base64) {
          const blob = await decodeBase64ToBlob(
            parsed.data.base64,
            audioFmt === 'wav' ? 'audio/wav' : 'audio/mpeg'
          )
          if (cancelled) return
          createdUrl = URL.createObjectURL(blob)
          setAudioPreviewUrl(createdUrl)
        } else {
          setAudioPreviewUrl(null)
        }
      })
      .catch(() => {
        if (!cancelled) setAudioPreviewUrl(null)
      })
      .finally(() => {
        if (!cancelled) setAudioLoading(false)
      })
    return () => {
      cancelled = true
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [activeArtifact?.id, activeArtifact?.currentVersion, activeArtifact?.exportFiles?.mp3, activeArtifact?.exportFiles?.wav, audioRetryNonce])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (editingTitle) {
        setEditingTitle(false)
        return
      }
      // ModalShell handles Escape for the topmost dialog (and stops propagation).
      if (hasOpenModal()) return
      if (view === 'export' || view === 'generating') {
        setView('workspace')
      } else if (view === 'template_detail') {
        setView('models')
      } else if (view === 'models' || view === 'workspace') {
        setView('projects')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editingTitle, view])

  // The host keeps extension pages mounted while the user switches tabs, so a
  // new click on this extension's sidebar icon has to bring the studio back to
  // its home screen. Without a listener the previous inner screen (workspace,
  // export, models...) would stay on screen instead of the projects home.
  useEffect(() => {
    const handleSidebarClick = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string; extensionId?: string }>).detail
      if (detail?.path !== `/extensions/${EXT_ID}` && detail?.extensionId !== EXT_ID) return
      suppressGenerationAutoOpenRef.current = true
      setView('projects')
      setModal('none')
      setProjectContextMenu(null)
      setArtifactContextMenu(null)
      setRenameProjectTarget(null)
      setRenameArtifactTarget(null)
      setEditingTitle(false)
      setSourcesPopoverOpen(false)
      setHeaderDropdownOpen(false)
      setFooterDropdownOpen(false)
      setLogoDropdownOpen(false)
      setSidebarSelectMode(false)
      setSelectedProjectIds([])
      requestAnimationFrame(() => {
        if (homeScrollRef.current) homeScrollRef.current.scrollTop = 0
      })
    }
    window.addEventListener('momai:sidebar-click', handleSidebarClick)
    return () => window.removeEventListener('momai:sidebar-click', handleSidebarClick)
  }, [])

  const t = (text: string, vars?: Record<string, string | number>) => translate(locale, text, vars)
  const GENERATING_STEPS = useMemo(() => generatingSteps(t), [locale])
  const TOOL_CATALOG = useMemo(
    () =>
      TOOL_CATALOG_BASE.map((tool) => ({
        ...tool,
        label: t(tool.label),
        description: t(tool.description),
        specLine: t(tool.specLine)
      })),
    [locale]
  )

  useEffect(() => {
    const unsubLocale = sdk.i18n?.onLocaleChange?.((loc: string) => setLocale(resolveLocale(loc)))
    const unsubJobs = sdk.jobs?.subscribe?.((job: any) => {
      if (job.extensionId && job.extensionId !== EXT_ID) return
      setJobs((prev) => [job, ...prev.filter((j) => j.jobId !== job.jobId)])
      if (job.status === 'done') {
        const activeId = activeProjectIdRef.current
        if (activeId) void loadProjectDataRef.current(activeId)
      }
    })
    void bootstrap()
    return () => {
      unsubLocale?.()
      unsubJobs?.()
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stopGenerationPoll()
    }
  }, [])

  useEffect(() => {
    if (initialLocaleRef.current === locale) return
    initialLocaleRef.current = locale
    let cancelled = false
    void Promise.all([
      sdk.api.get(`/extensions/${EXT_ID}/projects`, { locale }),
      sdk.api.get(`/extensions/${EXT_ID}/templates`, { locale })
    ]).then(([projectsRes, templatesRes]) => {
      if (cancelled) return
      const projectsParsed = unwrapApiResponse(projectsRes)
      const templatesParsed = unwrapApiResponse(templatesRes)
      if (projectsParsed.ok && Array.isArray(projectsParsed.data?.projects)) {
        setProjects(projectsParsed.data.projects)
        writeBootstrapCache({ projects: projectsParsed.data.projects })
      }
      if (templatesParsed.ok && Array.isArray(templatesParsed.data?.templates)) {
        setTemplates(templatesParsed.data.templates)
        writeBootstrapCache({ templates: templatesParsed.data.templates })
      }
    }).catch(() => {})
    return () => {
      cancelled = true
    }
  }, [locale])

  const pendingPersistedSourceCount = sources.filter(
    (source) => !String(source?.id || '').startsWith('temp-') && isPendingSourceStatus(source?.status)
  ).length

  useEffect(() => {
    const projectId = activeProject?.id || activeProjectIdRef.current
    if (!projectId || pendingPersistedSourceCount === 0) return
    let cancelled = false
    const refreshSources = async () => {
      const requestStartedAt = Date.now()
      const res = await sdk.api
        .get(`/extensions/${EXT_ID}/sources`, { projectId, locale, _ts: requestStartedAt })
        .catch(() => null)
      if (cancelled) return
      const parsed = unwrapApiResponse(res)
      if (!parsed.ok || activeProjectIdRef.current !== projectId) return
      const fetched = Array.isArray(parsed.data?.sources) ? parsed.data.sources : []
      const prevById = new Map(sourcesRef.current.map((source) => [String(source?.id || ''), source]))
      const failedSource = fetched.find(
        (source: any) =>
          source?.status === 'error' && prevById.get(String(source?.id || ''))?.status !== 'error'
      )
      if (failedSource) {
        const reason = failedSource.errorReason ? `: ${failedSource.errorReason}` : ''
        setErrorBanner(`${t('Erro ao adicionar fonte')}${reason}`)
      }
      setSources((prev) => mergeRefreshedSources(prev, fetched, requestStartedAt))
    }
    void refreshSources()
    const timer = window.setInterval(() => {
      void refreshSources()
    }, 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [activeProject?.id, pendingPersistedSourceCount, locale])

  async function bootstrap() {
    if (bootstrapStartedRef.current) return
    bootstrapStartedRef.current = true
    if (!initialCache) setLoading(true)

    // Hydrate voices, jobs and provider models in the background so remote
    // model queries never block the initial render.
    void (async () => {
      try {
        const [voicesRes, jobsRes, provRes, keysRes, localModelsRes] = await Promise.all([
          sdk.tts?.listVoices?.().catch(() => []),
          sdk.jobs?.list?.(EXT_ID).catch(() => ({ ok: false, data: [] })),
          sdk.api.get('/llm/providers').catch(() => null),
          sdk.api.get('/llm/keys').catch(() => null),
          sdk.api.get('/llm/models').catch(() => null)
        ])
        if (Array.isArray(voicesRes)) {
          setVoices(voicesRes)
          writeBootstrapCache({ voices: voicesRes })
        }
        const jobsParsed = unwrapApiResponse(jobsRes)
        if (jobsParsed.ok && Array.isArray(jobsParsed.data)) setJobs(jobsParsed.data)
        const provParsed = unwrapApiResponse(provRes)
        const keysParsed = unwrapApiResponse(keysRes)
        const localModelsParsed = unwrapApiResponse(localModelsRes)
        if (provParsed.ok && Array.isArray(provParsed.data?.providers)) {
          const keyMap: Record<string, any> = keysParsed.ok ? keysParsed.data?.keys || keysParsed.data || {} : {}
          const normalizeModel = (m: any): { id: string; label: string } | null => {
            if (typeof m === 'string' && m.trim()) return { id: m, label: m }
            if (m && typeof m === 'object' && (m.id || m.name)) {
              return { id: String(m.id || m.name), label: String(m.name || m.id) }
            }
            return null
          }
          const localDownloaded = Array.isArray(localModelsParsed.data?.models)
            ? localModelsParsed.data.models.map(normalizeModel).filter(Boolean)
            : []
          const enriched = await Promise.all(
            provParsed.data.providers.map(async (p: any) => {
              const keyEntry = resolveLlmKeyEntry(keyMap, p.id)
              const isConfigured = isProviderConfigured(p, keyEntry)
              let rawModels: any[] = Array.isArray(p.models) ? p.models : []
              if (p.id === 'local' && localDownloaded.length > 0) {
                rawModels = localDownloaded
              } else if (shouldFetchDynamicModels(p, keyEntry)) {
                const dynRes = await sdk.api.post('/llm/models', { provider: p.id }).catch(() => null)
                const dyn = unwrapApiResponse(dynRes)
                if (dyn.ok && Array.isArray(dyn.data?.models) && dyn.data.models.length > 0) {
                  rawModels = dyn.data.models
                }
              }
              const models = rawModels.map(normalizeModel).filter(Boolean) as Array<{ id: string; label: string }>
              return { id: String(p.id), name: String(p.name || p.id), models, isConfigured }
            })
          )
          const activeProviders = enriched.filter((p) => p.isConfigured && p.models.length > 0)
          setLlmProviders(activeProviders)
          writeBootstrapCache({ llmProviders: activeProviders })
        }
      } catch { }
    })()

    try {
      const fetchProjectsWithRetry = async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
          const res = await sdk.api.get(`/extensions/${EXT_ID}/projects`, { locale })
          const parsed = unwrapApiResponse(res)
          if (parsed.ok && Array.isArray(parsed.data?.projects)) return parsed.data.projects as any[]
          if (attempt < 3) await new Promise((r) => setTimeout(r, 1200))
        }
        return null
      }

      const [loadedProjects, tplRes] = await Promise.all([
        fetchProjectsWithRetry(),
        sdk.api.get(`/extensions/${EXT_ID}/templates`, { locale })
      ])
      if (loadedProjects && currentLocaleRef.current === locale) {
        setProjects(loadedProjects)
        writeBootstrapCache({ projects: loadedProjects })
      }
      const tplParsed = unwrapApiResponse(tplRes)
      const loadedTemplates = tplParsed.ok && Array.isArray(tplParsed.data?.templates) ? tplParsed.data.templates : undefined
      if (loadedTemplates && currentLocaleRef.current === locale) {
        setTemplates(loadedTemplates)
        writeBootstrapCache({ templates: loadedTemplates })
      }

      // Resume active generation if user navigated away and came back
      if (loadedProjects) {
        try {
          const entries = Object.values(readActiveGenerations(sessionStorage)).sort(
            (a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0)
          )
          const latest = entries[0]
          if (latest) {
            const proj = loadedProjects.find((p: any) => p.id === latest.projectId)
            if (proj) {
              await openProject(proj)
              return
            }
          }
        } catch { }
      }
    } catch (err: any) {
      if (!initialCache) setErrorBanner(err?.message || t('Erro ao inicializar MomAI Docs'))
    } finally {
      setLoading(false)
    }
  }

  function stopGenerationPoll() {
    if (genPollRef.current !== null) {
      window.clearInterval(genPollRef.current)
      genPollRef.current = null
    }
    genPollTokenRef.current += 1
  }

  function pollGenerationUntilDone(projectId: string, toolId: string) {
    stopGenerationPoll()
    const token = genPollTokenRef.current
    setSelectedTool(toolId)
    if (!suppressGenerationAutoOpenRef.current) setView('generating')
    setBusyMessage(`${t('Gerando...')} (${toolId})`)
    genPollRef.current = window.setInterval(async () => {
      if (token !== genPollTokenRef.current || !mountedRef.current) return
      try {
        const artRes = await sdk.api.get(`/extensions/${EXT_ID}/artifacts`, { projectId, locale })
        if (token !== genPollTokenRef.current || !mountedRef.current) return
        const parsed = unwrapApiResponse(artRes)
        if (!parsed.ok) return
        const ag = parsed.data?.activeGeneration
        const list = parsed.data?.artifacts || []
        if (ag) {
          const stepIdx = Math.min(
            GENERATING_STEPS.length - 1,
            Math.max(0, Math.floor((Number(ag.percent || 10) / 100) * GENERATING_STEPS.length))
          )
          if (activeProjectIdRef.current === projectId) setGenStep(stepIdx)
          return
        }
        stopGenerationPoll()
        for (const entry of activeGenerationsForProject(sessionStorage, projectId)) {
          removeActiveGeneration(sessionStorage, entry.requestId)
        }
        if (activeProjectIdRef.current !== projectId) return
        setBusyMessage(null)
        setArtifacts(list)
        if (list[0]) {
          setActiveArtifact(list[0])
          setPreviewPageIdx(0)
          setExportTab('export')
        }
        // The user may have returned home (for example by re-clicking the
        // sidebar icon) while the generation was being watched; in that case
        // keep the result available without stealing the screen back.
        if (!suppressGenerationAutoOpenRef.current) {
          setView(list[0] ? 'export' : 'workspace')
        }
      } catch {
        if (token !== genPollTokenRef.current || !mountedRef.current) return
        stopGenerationPoll()
        if (activeProjectIdRef.current !== projectId) return
        setBusyMessage(null)
        if (!suppressGenerationAutoOpenRef.current) setView('workspace')
      }
    }, 1500)
  }

  async function loadProjectData(projectId: string) {
    try {
      const fetchWithRetry = async (path: string) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await sdk.api.get(path, { projectId, locale, _ts: Date.now() }).catch(() => null)
          if (unwrapApiResponse(res).ok) return res
          if (attempt === 0) await new Promise((r) => setTimeout(r, 350))
        }
        return null
      }

      const [srcRes, artRes, bkRes] = await Promise.all([
        fetchWithRetry(`/extensions/${EXT_ID}/sources`),
        fetchWithRetry(`/extensions/${EXT_ID}/artifacts`),
        sdk.api.get(`/extensions/${EXT_ID}/brand-kits`, { projectId, locale, _ts: Date.now() }).catch(() => null)
      ])
      if (activeProjectIdRef.current && activeProjectIdRef.current !== projectId) return

      const srcParsed = unwrapApiResponse(srcRes)
      const artParsed = unwrapApiResponse(artRes)
      const bkParsed = unwrapApiResponse(bkRes)
      const nextSources = srcParsed.ok ? srcParsed.data?.sources || [] : null
      const nextArtifacts = artParsed.ok ? artParsed.data?.artifacts || [] : null

      if (nextSources !== null) setSources(nextSources)
      if (nextArtifacts !== null) {
        setArtifacts(nextArtifacts)
        if (nextArtifacts[0]) {
          setActiveArtifact(nextArtifacts[0])
          setPreviewPageIdx(0)
        } else {
          setActiveArtifact(null)
        }
      }

      if (nextSources !== null || nextArtifacts !== null) {
        const cached = projectCacheRef.current.get(projectId) || readProjectCache(projectId)
        const merged: ProjectDataCacheEntry = {
          sources: nextSources ?? cached?.sources ?? [],
          artifacts: nextArtifacts ?? cached?.artifacts ?? []
        }
        projectCacheRef.current.set(projectId, merged)
        writeProjectCache(projectId, merged)
      }

      if (artParsed.ok) {
        const list = artParsed.data?.artifacts || []
        if (artParsed.data?.activeGeneration) {
          pollGenerationUntilDone(projectId, artParsed.data.activeGeneration.toolId || selectedTool)
          return
        }
        try {
          const entries = activeGenerationsForProject(sessionStorage, projectId)
          if (entries.length > 0) {
            let shouldOpenExport = false
            for (const entry of entries) {
              removeActiveGeneration(sessionStorage, entry.requestId)
              if (list[0] && Number(list[0].createdAt || 0) >= Number(entry.startedAt || 0)) {
                shouldOpenExport = true
              }
            }
            if (shouldOpenExport && activeProjectIdRef.current === projectId) {
              setExportTab('export')
              if (!suppressGenerationAutoOpenRef.current) setView('export')
            }
          }
        } catch { }
      }
      if (bkParsed.ok) setBrandKit(bkParsed.data?.brandKit || null)
    } finally {
      if (!activeProjectIdRef.current || activeProjectIdRef.current === projectId) {
        setLoadingProjectData(false)
      }
    }
  }
  loadProjectDataRef.current = loadProjectData

  async function openProject(proj: any) {
    stopGenerationPoll()
    setBusyMessage(null)
    suppressGenerationAutoOpenRef.current = false
    activeProjectIdRef.current = proj.id
    setActiveProject(proj)
    setSuggestions([])
    applyChatMessages([])
    setMobilePanel('chat')
    setView('workspace')

    const cached = projectCacheRef.current.get(proj.id) || readProjectCache(proj.id)
    if (cached) {
      projectCacheRef.current.set(proj.id, cached)
      setSources(cached.sources)
      setArtifacts(cached.artifacts)
      setActiveArtifact(cached.artifacts[0] || null)
      setPreviewPageIdx(0)
      setLoadingProjectData(false)
    } else {
      setSources([])
      setArtifacts([])
      setActiveArtifact(null)
      setLoadingProjectData(true)
    }

    const chatKey = `chat_${String(proj.id).replace(/[^a-zA-Z0-9_-]/g, '_')}`
    const [savedChat] = await Promise.all([
      sdk.storage?.get?.(chatKey).catch(() => null),
      loadProjectData(proj.id)
    ])
    if (
      activeProjectIdRef.current === proj.id &&
      Array.isArray(savedChat) &&
      savedChat.length > 0 &&
      chatMessagesRef.current.length === 0
    ) {
      applyChatMessages(savedChat)
    }
  }

  async function createInstantProject(initialName = t('Projeto sem título'), profile = 'general') {
    if (creatingProjectRef.current) return null
    creatingProjectRef.current = true
    setBusyMessage(t('Criando projeto...'))
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/projects`, {
        action: 'create',
        name: initialName,
        profile,
        locale
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.project) {
        const created = parsed.data.project
        setProjects((prev) => {
          const next = [created, ...prev.filter((p) => p.id !== created.id)]
          writeBootstrapCache({ projects: next })
          return next
        })
        await openProject(created)
        return created
      }
      setErrorBanner(parsed.error || t('Falha ao criar projeto.'))
      return null
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao criar projeto.'))
      return null
    } finally {
      creatingProjectRef.current = false
      setBusyMessage(null)
    }
  }

  async function saveProjectTitle(projectId: string, nextName: string): Promise<boolean> {
    const clean = nextName.trim().slice(0, 72)
    if (!clean) return false
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/projects`, {
        action: 'update',
        projectId,
        name: clean,
        titleLocked: true
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.project) {
        const updated = parsed.data.project
        if (activeProjectIdRef.current === projectId) {
          setActiveProject(updated)
        }
        setProjects((prev) => {
          const next = prev.map((p) => (p.id === projectId ? updated : p))
          writeBootstrapCache({ projects: next })
          return next
        })
        return true
      }
      setErrorBanner(parsed.error || t('Falha ao salvar o título do projeto.'))
      return false
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao salvar o título do projeto.'))
      return false
    }
  }

  async function handleTogglePinProject(proj: any) {
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/projects`, {
        action: 'update',
        projectId: proj.id,
        pinned: !proj.pinned
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.project) {
        const updated = parsed.data.project
        if (activeProjectIdRef.current === proj.id) {
          setActiveProject(updated)
        }
        setProjects((prev) => {
          const next = prev.map((p) => (p.id === proj.id ? updated : p))
          writeBootstrapCache({ projects: next })
          return next
        })
      } else {
        setErrorBanner(parsed.error || t('Falha ao atualizar o projeto.'))
      }
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao atualizar o projeto.'))
    }
  }

  function openProjectContextMenu(e: React.MouseEvent, proj: any) {
    e.preventDefault()
    e.stopPropagation()
    setProjectContextMenu({ x: e.clientX, y: e.clientY, project: proj })
  }

  function openArtifactContextMenu(e: React.MouseEvent, art: any) {
    e.preventDefault()
    e.stopPropagation()
    setArtifactContextMenu({ x: e.clientX, y: e.clientY, artifact: art })
  }

  function openArtifactItem(art: any) {
    if (unseenArtifactIds.includes(art.id)) {
      setUnseenArtifactIds((prev) => prev.filter((id) => id !== art.id))
    }
    void sdk.badge?.clear?.(EXT_ID)
    setActiveArtifact(art)
    setPreviewPageIdx(0)
    setExportTab('export')
    setView('export')
  }

  async function handleDownloadArtifact(art: any) {
    const formats = Object.keys(art.exportFiles || {})
    const primaryFormat = formats[0] || 'pdf'
    setBusyMessage(t('Exportando {format}...', { format: primaryFormat.toUpperCase() }))
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/export`, {
        artifactId: art.id,
        format: primaryFormat
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.base64) {
        const blob = await decodeBase64ToBlob(parsed.data.base64)
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = parsed.data.fileName || `${art.title || 'momai-docs'}.${primaryFormat}`
        a.click()
        URL.revokeObjectURL(url)
      } else {
        setErrorBanner(parsed.error || t('Falha ao baixar arquivo.'))
      }
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao baixar arquivo.'))
    } finally {
      setBusyMessage(null)
    }
  }

  async function handleShareArtifact(art: any) {
    const shareText = `${art.title || t('Documento MomAI Docs')}${art.summary ? `\n\n${art.summary}` : ''}`
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        await navigator.share({ title: art.title || 'MomAI Docs', text: shareText })
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareText)
      }
    } catch {
      // ignore user-cancelled share
    }
  }

  async function handleConfirmRenameArtifact() {
    if (!renameArtifactTarget || !renameArtifactTarget.title.trim() || renameArtifactBusy) return
    const nextTitle = renameArtifactTarget.title.trim()
    setRenameArtifactBusy(true)
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/artifacts`, {
        action: 'rename',
        artifactId: renameArtifactTarget.id,
        title: nextTitle
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.artifact) {
        const updated = parsed.data.artifact
        setArtifacts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)))
        setActiveArtifact((prev: any) => (prev?.id === updated.id ? updated : prev))
        setRenameArtifactTarget(null)
      } else {
        setErrorBanner(parsed.error || t('Falha ao renomear arquivo.'))
      }
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao renomear arquivo.'))
    } finally {
      setRenameArtifactBusy(false)
    }
  }

  async function handleDeleteArtifact(art: any): Promise<boolean> {
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/artifacts`, {
        action: 'delete',
        artifactId: art.id
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok) {
        setArtifacts((prev) => prev.filter((a) => a.id !== art.id))
        if (activeArtifact?.id === art.id) {
          setActiveArtifact(null)
          setView('workspace')
        }
        return true
      }
      setErrorBanner(parsed.error || t('Falha ao excluir arquivo.'))
      return false
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao excluir arquivo.'))
      return false
    }
  }

  function applyUpdatedProject(updatedProj: any) {
    if (!updatedProj?.id) return
    setActiveProject((prev: any) => (prev?.id === updatedProj.id ? updatedProj : prev))
    setProjects((prev) => {
      const next = prev.map((p) => (p.id === updatedProj.id ? updatedProj : p))
      writeBootstrapCache({ projects: next })
      return next
    })
  }

  async function maybeAutoTitleProject(candidate: string, targetProjectId?: string) {
    const pid = targetProjectId || activeProject?.id
    const targetProj = (pid && projects.find((p) => p.id === pid)) || activeProject
    if (!targetProj) return
    if (targetProj.titleLocked) return
    const curName = String(targetProj.name || '').trim()
    if (curName && !isUntitledProject(curName, locale)) return
    const cleaned = candidate
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/^https?:\/\/(www\.)?/i, '')
      .trim()
      .slice(0, 56)
    if (!cleaned || isUntitledProject(cleaned, locale)) return
    await saveProjectTitle(targetProj.id, cleaned)
  }

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault()
    if (!newProjName.trim()) return
    const created = await createInstantProject(newProjName.trim(), newProjProfile)
    if (created) {
      setNewProjName('')
      setModal('none')
    }
  }

  async function performDeleteProject(projectId: string): Promise<boolean> {
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/projects`, {
        action: 'delete',
        projectId
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok) {
        setProjects((prev) => {
          const next = prev.filter((p) => p.id !== projectId)
          writeBootstrapCache({ projects: next })
          return next
        })
        setSelectedProjectIds((prev) => prev.filter((id) => id !== projectId))
        if (activeProjectIdRef.current === projectId) {
          activeProjectIdRef.current = null
          stopGenerationPoll()
          setActiveProject(null)
          setView('projects')
        }
        return true
      }
      setErrorBanner(parsed.error || t('Falha ao excluir projeto.'))
      return false
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao excluir projeto.'))
      return false
    }
  }

  async function performBulkDeleteProjects(idsToDelete: string[]): Promise<boolean> {
    if (idsToDelete.length === 0) return true
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/projects`, {
        action: 'delete_many',
        projectIds: idsToDelete
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok) {
        const deletedSet = new Set<string>(Array.isArray(parsed.data?.deleted) ? parsed.data.deleted : idsToDelete)
        setProjects((prev) => {
          const next = prev.filter((p) => !deletedSet.has(p.id))
          writeBootstrapCache({ projects: next })
          return next
        })
        if (activeProjectIdRef.current && deletedSet.has(activeProjectIdRef.current)) {
          activeProjectIdRef.current = null
          stopGenerationPoll()
          setActiveProject(null)
          setView('projects')
        }
        setSelectedProjectIds([])
        setSidebarSelectMode(false)
        return true
      }
      setErrorBanner(parsed.error || t('Falha ao excluir projetos.'))
      return false
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao excluir projetos.'))
      return false
    }
  }

  async function handleFileDrop(files: FileList | null) {
    if (!files || !activeProjectIdRef.current) return
    setErrorBanner(null)
    const projectId = activeProjectIdRef.current
    for (const file of Array.from(files)) {
      if (activeProjectIdRef.current !== projectId) break
      const intakeError = validateFileForIntake(file, FILE_INTAKE_POLICIES.sourceFile)
      if (intakeError) {
        setErrorBanner(formatFileIntakeError(intakeError, t))
        continue
      }
      const optimistic = createOptimisticSource({
        projectId,
        kind: 'file',
        title: file.name,
        fileName: file.name
      })
      const tempId = String(optimistic.id)
      setSources((prev) => [optimistic, ...prev])
      try {
        const base64 = await fileToBase64(file)
        if (activeProjectIdRef.current !== projectId) break
        const res = await sdk.api.post(`/extensions/${EXT_ID}/sources`, {
          locale,
          projectId,
          kind: 'file',
          fileName: file.name,
          mimeType: file.type,
          contentBase64: base64,
          background: true
        })
        const parsed = unwrapApiResponse(res)
        if (activeProjectIdRef.current !== projectId) break
        if (parsed.ok && parsed.data?.source) {
          setSources((prev) => mergeSavedSource(prev, tempId, parsed.data.source))
          if (parsed.data.project) applyUpdatedProject(parsed.data.project)
        } else {
          setSources((prev) => removeOptimisticSource(prev, tempId))
          const errMsg = parsed.error || parsed.data?.message
          if (errMsg) setErrorBanner(String(errMsg))
        }
      } catch (err: any) {
        logUiError('handleFileDrop', err)
        if (activeProjectIdRef.current === projectId) {
          setSources((prev) => removeOptimisticSource(prev, tempId))
          setErrorBanner(err?.message || t('Erro ao processar {name}', { name: file.name }))
        }
      }
    }
  }

  async function handleAddLinkSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!activeProjectIdRef.current || !addLinkValue.trim() || addLinkBusy) return
    const val = addLinkValue.trim()
    const kind = addLinkKind
    const projectId = activeProjectIdRef.current
    setErrorBanner(null)
    setAddLinkBusy(true)
    const title = kind === 'text' ? t('Nota {time}', { time: new Date().toLocaleTimeString(locale) }) : val
    const optimistic = createOptimisticSource({
      projectId,
      kind,
      title,
      url: kind !== 'text' ? val : undefined
    })
    const tempId = String(optimistic.id)
    setSources((prev) => [optimistic, ...prev])
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/sources`, {
        locale,
        projectId,
        kind,
        background: true,
        ...(kind === 'text' ? { title, text: val } : { url: val })
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.source) {
        if (activeProjectIdRef.current === projectId) {
          setSources((prev) => mergeSavedSource(prev, tempId, parsed.data.source))
          if (parsed.data.project) applyUpdatedProject(parsed.data.project)
        }
        setModal('none')
        setAddLinkValue('')
      } else {
        if (activeProjectIdRef.current === projectId) {
          const errorMessage = parsed.error || t('Erro ao adicionar fonte')
          logUiError('handleAddLinkSubmit', parsed.error || errorMessage)
          setSources((prev) => removeOptimisticSource(prev, tempId))
          setErrorBanner(errorMessage)
        }
      }
    } catch (err: any) {
      if (activeProjectIdRef.current === projectId) {
        logUiError('handleAddLinkSubmit', err)
        setSources((prev) => removeOptimisticSource(prev, tempId))
        setErrorBanner(err?.message || t('Erro ao adicionar fonte'))
      }
    } finally {
      setAddLinkBusy(false)
    }
  }

  async function performRemoveSource(sourceId: string): Promise<boolean> {
    const projectId = activeProjectIdRef.current
    if (!projectId) return false
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/sources`, {
        locale,
        action: 'delete',
        projectId,
        sourceId
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok) {
        if (activeProjectIdRef.current === projectId) {
          setSources((prev) => prev.filter((s) => s.id !== sourceId))
        }
        return true
      }
      setErrorBanner(parsed.error || t('Falha ao remover fonte.'))
      return false
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao remover fonte.'))
      return false
    }
  }

  async function addInlineSource(kind: 'url' | 'text', val: string): Promise<boolean> {
    const projectId = activeProjectIdRef.current
    const cleanVal = val.trim()
    if (!projectId || !cleanVal || inlineSourceBusy) return false
    const title =
      kind === 'text'
        ? t('Nota {time}', { time: new Date().toLocaleTimeString(locale) })
        : cleanVal
    const optimistic = createOptimisticSource({
      projectId,
      kind,
      title,
      url: kind === 'url' ? cleanVal : undefined
    })
    const tempId = String(optimistic.id)
    setErrorBanner(null)
    setInlineSourceBusy(true)
    setSources((prev) => [optimistic, ...prev])
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/sources`, {
        locale,
        projectId,
        kind,
        background: true,
        ...(kind === 'text' ? { title, text: cleanVal } : { url: cleanVal })
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.source) {
        if (activeProjectIdRef.current === projectId) {
          setSources((prev) => mergeSavedSource(prev, tempId, parsed.data.source))
          if (parsed.data.project) applyUpdatedProject(parsed.data.project)
        }
        return true
      }
      if (activeProjectIdRef.current === projectId) {
        const errorMessage = parsed.error || t('Erro ao adicionar fonte')
        logUiError('addInlineSource', parsed.error || errorMessage)
        setSources((prev) => removeOptimisticSource(prev, tempId))
        setErrorBanner(errorMessage)
      }
      return false
    } catch (err: any) {
      if (activeProjectIdRef.current === projectId) {
        logUiError('addInlineSource', err)
        setSources((prev) => removeOptimisticSource(prev, tempId))
        setErrorBanner(err?.message || t('Erro ao adicionar fonte'))
      }
      return false
    } finally {
      setInlineSourceBusy(false)
    }
  }

  async function handleDiscoverSources(e?: React.FormEvent): Promise<boolean> {
    e?.preventDefault()
    if (!activeProjectIdRef.current || !discoverQuery.trim() || discoverBusy) return false
    const projectId = activeProjectIdRef.current
    setMobilePanel('sources')
    setDiscoverBusy(true)
    setErrorBanner(null)
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/sources/discover`, {
        locale,
        projectId,
        query: discoverQuery.trim(),
        limit: 6
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && Array.isArray(parsed.data?.suggestions)) {
        if (activeProjectIdRef.current === projectId) setSuggestions(parsed.data.suggestions)
        if (parsed.data.suggestions.length === 0) {
          setErrorBanner(t("Nenhuma sugestão encontrada para esse termo. Tente palavras-chave mais amplas."))
        }
        return true
      }
      logUiError('handleDiscoverSources', parsed.error || 'discover_failed')
      setErrorBanner(parsed.error || t('Falha ao buscar fontes.'))
      return false
    } catch (err: any) {
      logUiError('handleDiscoverSources', err)
      setErrorBanner(err?.message || t('Falha ao buscar fontes.'))
      return false
    } finally {
      setDiscoverBusy(false)
    }
  }

  async function approveSuggestion(sug: any) {
    const suggestionKey = String(sug.id || sug.url || '')
    if (!activeProjectIdRef.current || approvingSuggestionKeysRef.current.has(suggestionKey)) return
    const projectId = activeProjectIdRef.current
    const kind = sug.kind === 'youtube' ? 'youtube' : 'url'
    const optimistic = createOptimisticSource({
      projectId,
      kind,
      title: sug.title || sug.url,
      url: sug.url
    })
    const tempId = String(optimistic.id)
    markSuggestionApproving(suggestionKey, true)
    setErrorBanner(null)
    setSources((prev) => [optimistic, ...prev])
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/sources`, {
        locale,
        projectId,
        kind,
        title: sug.title,
        url: sug.url,
        background: true
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.source) {
        if (activeProjectIdRef.current === projectId) {
          setSources((prev) => mergeSavedSource(prev, tempId, parsed.data.source))
          if (parsed.data.project) applyUpdatedProject(parsed.data.project)
        }
        setSuggestions((prev) =>
          prev.filter((s) => (sug.id ? s.id !== sug.id : true) && (sug.url ? s.url !== sug.url : true))
        )
      } else {
        if (activeProjectIdRef.current === projectId) {
          const errorMessage = parsed.error || t('Erro ao adicionar fonte')
          logUiError('approveSuggestion', parsed.error || errorMessage)
          setSources((prev) => removeOptimisticSource(prev, tempId))
          setErrorBanner(errorMessage)
        }
      }
    } catch (err: any) {
      if (activeProjectIdRef.current === projectId) {
        logUiError('approveSuggestion', err)
        setSources((prev) => removeOptimisticSource(prev, tempId))
        setErrorBanner(err?.message || t('Erro ao adicionar fonte'))
      }
    } finally {
      markSuggestionApproving(suggestionKey, false)
    }
  }

  async function runGeneration(
    projId: string,
    toolId: string,
    label: string,
    emoji: string,
    payload: Record<string, any>,
    replaceId?: string,
    customTempId?: string
  ) {
    const tempId = customTempId || `gen-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    setErrorBanner(null)
    if (replaceId) {
      setGeneratingItems((prev) =>
        prev.map((item) =>
          item.id === replaceId ? { id: tempId, projectId: projId, toolId, label, emoji, status: 'running', payload } : item
        )
      )
    } else {
      setGeneratingItems((prev) => [
        { id: tempId, projectId: projId, toolId, label, emoji, status: 'running', payload },
        ...prev
      ])
    }

    const startedAt = Date.now()
    writeActiveGeneration(sessionStorage, { projectId: projId, requestId: tempId, toolId, startedAt })
    let timedOut = false

    try {
      const initialRes = await sdk.api.post(`/extensions/${EXT_ID}/generate`, {
        ...payload,
        requestId: tempId,
        async: true,
        locale
      })
      let parsed = unwrapApiResponse(initialRes)
      if (parsed.ok && parsed.data?.queued) {
        const maxWaitMs = 10 * 60_000
        let finished = false
        while (Date.now() - startedAt < maxWaitMs) {
          if (!mountedRef.current || cancelledGenIdsRef.current.has(tempId)) return
          await new Promise((r) => setTimeout(r, 1500))
          if (!mountedRef.current || cancelledGenIdsRef.current.has(tempId)) return
          const pollRes = await sdk.api
            .get(`/extensions/${EXT_ID}/artifacts?projectId=${encodeURIComponent(projId)}&requestId=${encodeURIComponent(tempId)}`)
            .catch(() => null)
          const pollParsed = unwrapApiResponse(pollRes)
          const st = pollParsed.data?.jobStatus
          if (!st) continue
          if (typeof st.percent === 'number' || st.detail) {
            if (mountedRef.current) {
              setGeneratingItems((prev) =>
                prev.map((item) =>
                  item.id === tempId
                    ? {
                      ...item,
                      percent: typeof st.percent === 'number' ? st.percent : item.percent,
                      stageDetail: st.detail || item.stageDetail
                    }
                    : item
                )
              )
            }
          }
          if (st.status === 'done' && st.artifact) {
            parsed = { ok: true, data: { ok: true, artifact: st.artifact }, raw: pollRes }
            finished = true
            break
          }
          if (st.status === 'cancelled') {
            parsed = { ok: true, data: { ok: false, cancelled: true }, raw: pollRes }
            finished = true
            break
          }
          if (st.status === 'error') {
            parsed = { ok: true, data: { ok: false, error: st.error || t('Falha na geração.') }, raw: pollRes }
            finished = true
            break
          }
        }
        if (!finished) timedOut = true
      }
      if (cancelledGenIdsRef.current.has(tempId)) return
      if (timedOut) {
        if (mountedRef.current) {
          setGeneratingItems((prev) =>
            prev.map((item) =>
              item.id === tempId
                ? { ...item, status: 'running', stageDetail: t('Continuando em segundo plano...') }
                : item
            )
          )
        }
        return
      }
      if (parsed.ok && parsed.data?.artifact) {
        const artifact = parsed.data.artifact
        if (activeProjectIdRef.current === projId) {
          setArtifacts((prev) => [artifact, ...prev.filter((a) => a.id !== artifact.id)])
          applyChatMessages((prev) =>
            prev.map((m) =>
              m.generation?.requestId === tempId
                ? {
                    ...m,
                    generation: {
                      ...m.generation,
                      artifactId: artifact.id,
                      label: artifact.title || m.generation.label
                    }
                  }
                : m
            )
          )
        }
        if (artifact.id) {
          setUnseenArtifactIds((prev) => [artifact.id, ...prev.filter((id) => id !== artifact.id)])
        }
        void sdk.badge?.set?.(true, EXT_ID)
        void maybeAutoTitleProject(artifact.title || payload.instructions || label, projId)
        void sdk.notifications
          ?.send?.({
            title: t('Documento pronto'),
            body: t('{title} foi gerado no MomAI Docs.', { title: artifact.title || label })
          })
          ?.catch?.(() => { })
      } else if (!parsed.data?.cancelled) {
        const rawErr = parsed.error || parsed.data?.error || t('Falha na geração.')
        if (mountedRef.current) {
          setErrorBanner(
            rawErr === 'llm_provider_request_failed'
              ? t('O provedor de IA falhou ou ficou sobrecarregado (llm_provider_request_failed). Verifique se o modelo está ativo e tente novamente.')
              : rawErr
          )
        }
      }
    } catch (err: any) {
      if (!cancelledGenIdsRef.current.has(tempId) && mountedRef.current) {
        setErrorBanner(err?.message || t('Falha na geração.'))
      }
    } finally {
      if (!timedOut) {
        removeActiveGeneration(sessionStorage, tempId)
      }
      if (!timedOut && !cancelledGenIdsRef.current.has(tempId) && mountedRef.current) {
        setGeneratingItems((prev) => prev.filter((item) => item.id !== tempId))
      }
    }
  }

  function stopGeneratingItem(id: string) {
    cancelledGenIdsRef.current.add(id)
    removeActiveGeneration(sessionStorage, id)
    setGeneratingItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, status: 'stopped' } : item))
    )
    void sdk.api.post(`/extensions/${EXT_ID}/generate`, { cancelRequestId: id }).catch(() => { })
  }

  async function resumeGeneratingItem(item: {
    id: string
    projectId: string
    toolId: string
    label: string
    emoji: string
    payload: Record<string, any>
  }) {
    // Keep the old id in cancelledGenIdsRef so any late response from the stopped run is ignored,
    // and first check if the stopped run already finished on the backend.
    const check = await sdk.api
      .post(`/extensions/${EXT_ID}/generate`, { cancelRequestId: item.id })
      .catch(() => null)
    if (check?.data?.artifact) {
      const completed = check.data.artifact
      setGeneratingItems((prev) => prev.filter((x) => x.id !== item.id))
      setArtifacts((prev) => [completed, ...prev.filter((a) => a.id !== completed.id)])
      if (completed.id) {
        setUnseenArtifactIds((prev) => [completed.id, ...prev.filter((id) => id !== completed.id)])
      }
      return
    }
    await runGeneration(item.projectId, item.toolId, item.label, item.emoji, item.payload, item.id)
  }

  function dismissGeneratingItem(id: string) {
    cancelledGenIdsRef.current.delete(id)
    setGeneratingItems((prev) => prev.filter((item) => item.id !== id))
  }

  async function handleGenerate(overrideTool?: string) {
    if (!activeProject) return
    const proj = activeProject
    const toolId = overrideTool || selectedTool
    const toolSpec = TOOL_CATALOG.find((x) => x.id === toolId) || activeToolSpec
    const currentInstructions = instructions.trim()
    const currentTemplate = selectedTemplate || undefined
    const currentTargetSizeHint = resolveTargetSizeHint(toolId, targetSize, customTargetSize, locale)
    const currentAttachments = docAttachments.map((a) => ({ name: a.name, base64: a.base64 }))

    setInstructions('')
    setTargetSize('auto')
    setCustomTargetSize('')
    setDocAttachments([])
    if (currentInstructions) addToHistory(currentInstructions)
    const payload = {
      projectId: proj.id,
      toolId,
      templateId: currentTemplate,
      instructions: currentInstructions || undefined,
      groundingMode: proj.groundingMode,
      ...(toolId === 'letterhead' && letterheadFile
        ? { letterheadFileBase64: letterheadFile.base64, letterheadFileName: letterheadFile.name }
        : {}),
      options: {
        voice: voiceA || undefined,
        voiceA,
        voiceB: speakerCount === 2 ? voiceB : undefined,
        speakerCount,
        includeSubtitles,
        ...(currentTargetSizeHint ? { targetSizeHint: currentTargetSizeHint } : {}),
        ...exportOptions,
        brandHeaderLogoBase64: brandHeaderLogo?.base64 || undefined,
        brandFooterLogoBase64: brandFooterLogo?.base64 || undefined,
        brandLogoInHeader: Boolean(brandHeaderLogo),
        brandLogoInFooter: Boolean(brandFooterLogo),
        brandHeaderText: brandHeaderText.trim() || undefined,
        brandFooterText: brandFooterText.trim() || undefined,
        brandHeaderAlign,
        brandFooterAlign,
        attachments: currentAttachments
      }
    }
    await runGeneration(proj.id, toolId, toolSpec.label, toolSpec.emoji, payload)
  }

  async function handleRefine() {
    if (!activeArtifact || !refineText.trim() || refineBusy) return
    const targetArtifact = activeArtifact
    const instruction = refineText.trim()
    const refineSizeHint = resolveTargetSizeHint(targetArtifact.toolId, refineTargetSize, refineCustomTargetSize, locale)
    const projId = activeProject?.id || targetArtifact.projectId
    const toolSpec = TOOL_CATALOG.find((x) => x.id === targetArtifact.toolId)
    const tempId = `refine-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`

    addToHistory(instruction)
    setRefineTargetSize('auto')
    setRefineCustomTargetSize('')
    setErrorBanner(null)
    setRefineBusy(true)

    setGeneratingItems((prev) => [
      {
        id: tempId,
        projectId: projId,
        toolId: targetArtifact.toolId,
        label: targetArtifact.title || toolSpec?.label || t('Revisão'),
        emoji: toolSpec?.emoji || '📄',
        status: 'running',
        percent: 15,
        stageDetail: t('Aplicando revisão...'),
        payload: {
          artifactId: targetArtifact.id,
          instruction,
          ...(refineSizeHint ? { targetSizeHint: refineSizeHint } : {})
        }
      },
      ...prev
    ])

    setMobilePanel('studio')
    setView('workspace')

    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/refine`, {
        artifactId: targetArtifact.id,
        instruction,
        ...(refineSizeHint ? { targetSizeHint: refineSizeHint } : {}),
        locale
      })
      if (cancelledGenIdsRef.current.has(tempId)) return
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.artifact) {
        const updated = parsed.data.artifact
        if (activeProjectIdRef.current === projId) {
          setArtifacts((prev) => [updated, ...prev.filter((a) => a.id !== updated.id)])
          setActiveArtifact((prev: any) => (prev?.id === updated.id ? updated : prev))
        }
        setRefineText('')
        if (updated.id) {
          setUnseenArtifactIds((prev) => [updated.id, ...prev.filter((id) => id !== updated.id)])
        }
        void sdk.badge?.set?.(true, EXT_ID)
        void sdk.notifications
          ?.send?.({
            title: t('Documento atualizado'),
            body: t('{title} foi revisado no MomAI Docs.', { title: updated.title || targetArtifact.title })
          })
          ?.catch?.(() => { })
      } else {
        setErrorBanner(parsed.error || parsed.data?.error || t('Falha ao refinar artefato.'))
      }
    } catch (err: any) {
      if (!cancelledGenIdsRef.current.has(tempId)) {
        setErrorBanner(err?.message || t('Falha ao refinar artefato.'))
      }
    } finally {
      setRefineBusy(false)
      if (!cancelledGenIdsRef.current.has(tempId)) {
        setGeneratingItems((prev) => prev.filter((item) => item.id !== tempId))
      }
    }
  }

  async function handleExport(format: string) {
    if (!activeArtifact) return
    setBusyMessage(t('Exportando {format}...', { format: format.toUpperCase() }))
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/export`, {
        artifactId: activeArtifact.id,
        format
      })
      const parsed = unwrapApiResponse(res)
      if (parsed.ok && parsed.data?.base64) {
        const blob = await decodeBase64ToBlob(parsed.data.base64)
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = parsed.data.fileName || `momai-docs.${format}`
        a.click()
        URL.revokeObjectURL(url)
      } else {
        setErrorBanner(parsed.error || t('Erro ao exportar.'))
      }
    } catch (err: any) {
      setErrorBanner(err?.message || t('Erro ao exportar.'))
    } finally {
      setBusyMessage(null)
    }
  }

  async function handleOpenFile(format: string) {
    if (!activeArtifact) return
    setBusyMessage(t('Exportando {format}...', { format: format.toUpperCase() }))
    try {
      const res = await sdk.api.post(`/extensions/${EXT_ID}/export`, {
        artifactId: activeArtifact.id,
        format,
        open: true
      })
      const parsed = unwrapApiResponse(res)
      if (!parsed.ok) {
        setErrorBanner(parsed.error || t('Erro ao exportar.'))
      }
    } catch (err: any) {
      setErrorBanner(err?.message || t('Erro ao exportar.'))
    } finally {
      setBusyMessage(null)
    }
  }

  async function addBrandImageFromFile(file: File | null | undefined, target: 'header' | 'footer') {
    if (!file) return
    const intakeError = validateFileForIntake(file, FILE_INTAKE_POLICIES.brandImage)
    if (intakeError) {
      setErrorBanner(
        intakeError.code === 'unsupported_type'
          ? t("Envie uma imagem PNG, JPG ou WEBP para o timbre.")
          : formatFileIntakeError(intakeError, t)
      )
      return
    }
    try {
      const base64 = await fileToBase64(file)
      if (target === 'header') setBrandHeaderLogo({ name: file.name, base64 })
      else setBrandFooterLogo({ name: file.name, base64 })
    } catch (err: any) {
      setErrorBanner(err?.message || t('Falha ao ler arquivo'))
    }
  }

  async function pasteBrandImageFromClipboard(target: 'header' | 'footer') {
    try {
      if (!sdk.clipboard?.read) return
      const res = await sdk.clipboard.read()
      if (res?.ok && res.type === 'image' && res.dataUrl) {
        const payload = { name: `clipboard-${Date.now()}.png`, base64: res.dataUrl }
        if (target === 'header') setBrandHeaderLogo(payload)
        else setBrandFooterLogo(payload)
      } else {
        setErrorBanner(t("Nenhuma imagem encontrada na área de transferência."))
      }
    } catch {
      setErrorBanner(t("Não foi possível ler a imagem da área de transferência."))
    }
  }

  async function addChatAttachmentsFromFiles(files: FileList | File[] | null) {
    if (!files) return
    const list = Array.from(files)
    const next: Array<{ id: string; name: string; mimeType: string; base64: string; isImage: boolean }> = []
    let firstError: string | null = null
    for (const file of list) {
      const intakeError = validateFileForIntake(file, FILE_INTAKE_POLICIES.chatAttachment)
      if (intakeError) {
        if (!firstError) firstError = formatFileIntakeError(intakeError, t)
        continue
      }
      try {
        const base64 = await fileToBase64(file)
        const isImage = /^image\//i.test(file.type) || /\.(png|jpe?g|webp|gif)$/i.test(file.name)
        next.push({
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: file.name || `anexo-${Date.now()}.png`,
          mimeType: file.type || (isImage ? 'image/png' : 'application/octet-stream'),
          base64,
          isImage
        })
      } catch (err: any) {
        if (!firstError) firstError = err?.message || t('Erro ao processar {name}', { name: file.name })
      }
    }
    if (firstError) setErrorBanner(firstError)
    if (next.length > 0) setChatAttachments((prev) => [...prev, ...next])
  }

  function stopChatMessage(msgId: string) {
    stoppedChatIdsRef.current.add(msgId)
    activeChatIdsRef.current.delete(msgId)
    syncChatBusy()
    applyChatMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, streaming: false, stopped: true } : m))
    )
  }

  async function resumeChatMessage(msgId: string, queryText: string) {
    stoppedChatIdsRef.current.delete(msgId)
    applyChatMessages((prev) => prev.filter((m) => m.id !== msgId))
    await handleChatAsk(undefined, queryText, true)
  }

  async function handleChatAsk(e?: React.FormEvent, presetQuery?: string, skipUserPush?: boolean) {
    e?.preventDefault()
    const projectId = activeProjectIdRef.current
    const rawQ = (presetQuery ?? chatQuery).trim()
    const pendingAttachments = presetQuery ? [] : chatAttachments
    if (!projectId || (!rawQ && pendingAttachments.length === 0)) return
    if (activeChatIdsRef.current.size > 0) return
    const q = rawQ || t('Analise os anexos enviados.')
    if (!presetQuery) {
      if (rawQ) addToHistory(rawQ)
      setChatQuery('')
      setChatAttachments([])
    }
    const history = chatMessagesRef.current
      .filter((m) => !m.streaming && m.text.trim())
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.text }))
    const assistantId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const userMsg: ChatMessage = {
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      text: rawQ || `📎 ${pendingAttachments.map((a) => a.name).join(', ')}`,
      ...(pendingAttachments.length > 0
        ? { attachments: pendingAttachments.map((a) => ({ name: a.name, isImage: a.isImage, base64: a.isImage ? a.base64 : undefined })) }
        : {})
    }
    if (activeProjectIdRef.current !== projectId) return
    activeChatIdsRef.current.add(assistantId)
    syncChatBusy()
    applyChatMessages((prev) => [
      ...prev,
      ...(skipUserPush ? [] : [userMsg]),
      { id: assistantId, role: 'assistant', text: '', streaming: true, query: q }
    ])
    try {
      if (pendingAttachments.length > 0) {
        for (const att of pendingAttachments) {
          if (stoppedChatIdsRef.current.has(assistantId) || activeProjectIdRef.current !== projectId) return
          const srcRes = await sdk.api.post(`/extensions/${EXT_ID}/sources`, {
            locale,
            projectId,
            kind: 'file',
            fileName: att.name,
            mimeType: att.mimeType,
            contentBase64: att.base64
          })
          const srcParsed = unwrapApiResponse(srcRes)
          if (activeProjectIdRef.current !== projectId) return
          if (srcParsed.ok && srcParsed.data?.source) {
            setSources((prev) => [
              srcParsed.data.source,
              ...prev.filter((s) => s.id !== srcParsed.data.source.id)
            ])
          }
        }
      }
      if (stoppedChatIdsRef.current.has(assistantId) || activeProjectIdRef.current !== projectId) return
      const res = await sdk.api.post(`/extensions/${EXT_ID}/sources/query`, {
        projectId,
        query: q,
        answerWithCitations: true,
        history,
        locale
      })
      if (stoppedChatIdsRef.current.has(assistantId) || activeProjectIdRef.current !== projectId) return
      const parsed = unwrapApiResponse(res)
      const genAction = parsed.data?.generatedAction
      let chatGenMeta: { requestId: string; toolId: string; label: string; emoji: string; artifactId?: string } | undefined
      if (genAction?.toolId) {
        const matchedTool = TOOL_CATALOG.find((x) => x.id === genAction.toolId)
        if (matchedTool) {
          const genRequestId = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
          chatGenMeta = {
            requestId: genRequestId,
            toolId: matchedTool.id,
            label: matchedTool.label,
            emoji: matchedTool.emoji
          }
          const currentProject = activeProject
          const genPayload = {
            projectId,
            toolId: matchedTool.id,
            templateId: genAction.templateId || undefined,
            instructions: String(genAction.instructions || q).trim() || undefined,
            groundingMode: currentProject?.groundingMode,
            options: {
              voice: voiceA || undefined,
              voiceA,
              voiceB: speakerCount === 2 ? voiceB : undefined,
              speakerCount,
              includeSubtitles,
              ...exportOptions,
              brandHeaderLogoBase64: brandHeaderLogo?.base64 || undefined,
              brandFooterLogoBase64: brandFooterLogo?.base64 || undefined,
              brandLogoInHeader: Boolean(brandHeaderLogo),
              brandLogoInFooter: Boolean(brandFooterLogo),
              brandHeaderText: brandHeaderText.trim() || undefined,
              brandFooterText: brandFooterText.trim() || undefined,
              brandHeaderAlign,
              brandFooterAlign
            }
          }
          void runGeneration(
            projectId,
            matchedTool.id,
            matchedTool.label,
            matchedTool.emoji,
            genPayload,
            undefined,
            genRequestId
          )
        }
      }
      const fullText = String(
        parsed.data?.answer || parsed.data?.error || parsed.error || t('Não consegui gerar uma resposta agora. Tente novamente.')
      )
      const citations = parsed.data?.citations || []
      const tokens = fullText.split(/(\s+)/)
      const step = Math.max(2, Math.ceil(tokens.length / 45))
      let idx = 0
      await new Promise<void>((resolve) => {
        const tick = () => {
          if (stoppedChatIdsRef.current.has(assistantId) || activeProjectIdRef.current !== projectId) {
            resolve()
            return
          }
          idx = Math.min(tokens.length, idx + step)
          const partial = tokens.slice(0, idx).join('')
          const done = idx >= tokens.length
          applyChatMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    text: partial,
                    streaming: !done,
                    ...(chatGenMeta ? { generation: m.generation || chatGenMeta } : {}),
                    ...(done ? { citations } : {})
                  }
                : m
            )
          )
          if (done) resolve()
          else window.setTimeout(tick, 18)
        }
        tick()
      })
      if (stoppedChatIdsRef.current.has(assistantId) || activeProjectIdRef.current !== projectId) return
      const chatKey = `chat_${String(projectId).replace(/[^a-zA-Z0-9_-]/g, '_')}`
      const nextToSave = chatMessagesRef.current
        .map((m) => ({
          ...(m.id ? { id: m.id } : {}),
          role: m.role,
          text: m.text,
          ...(m.citations?.length ? { citations: m.citations } : {}),
          ...(m.attachments
            ? { attachments: m.attachments.map((a) => ({ name: a.name, isImage: a.isImage })) }
            : {}),
          ...(m.generation ? { generation: m.generation } : {})
        }))
        .slice(-40)
      void sdk.storage?.set?.(chatKey, nextToSave)?.catch?.(() => { })
    } catch (err: any) {
      if (stoppedChatIdsRef.current.has(assistantId)) return
      if (activeProjectIdRef.current !== projectId) return
      applyChatMessages((prev) =>
        prev.map((m) =>
          m.id === assistantId
            ? { ...m, text: err?.message || t('Erro ao consultar o assistente.'), streaming: false }
            : m
        )
      )
    } finally {
      activeChatIdsRef.current.delete(assistantId)
      syncChatBusy()
    }
  }

  async function startFromTool(tool: ToolSpec) {
    setSelectedTool(tool.id)
    setSelectedTemplate('')
    setMobilePanel('chat')
    if (activeProject && view !== 'projects' && view !== 'models') {
      setView('workspace')
      setConfigStep('config')
      setModal('generate_config')
      return
    }
    const profile =
      tool.category === 'academic' ? 'student' : tool.category === 'official' ? 'public_servant' : 'executive'
    const created = await createInstantProject(t('Projeto sem título'), profile)
    if (!created) return
    setConfigStep('sources')
    setModal('generate_config')
  }

  const sortedProjects = useMemo(() => {
    return [...projects].sort((a, b) => {
      const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
      if (pinDiff !== 0) return pinDiff
      return Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0)
    })
  }, [projects])

  const filteredTools = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    return TOOL_CATALOG.filter((tool) => {
      if (modelCategory !== 'all' && tool.category !== modelCategory) return false
      if (!q) return true
      const categoryLabel = TOOL_CATEGORIES.find((c) => c.id === tool.category)?.label || ''
      return (
        tool.label.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q) ||
        tool.category.toLowerCase().includes(q) ||
        t(categoryLabel).toLowerCase().includes(q) ||
        tool.formats.some((f) => f.toLowerCase().includes(q))
      )
    })
  }, [TOOL_CATALOG, modelCategory, modelSearch, locale])

  const activeToolSpec = useMemo(
    () => TOOL_CATALOG.find((x) => x.id === selectedTool) || TOOL_CATALOG[0],
    [TOOL_CATALOG, selectedTool]
  )

  const toolTemplates = useMemo(() => {
    const apiMatches = templates.filter((tpl) => tpl.toolId === selectedTool)
    if (apiMatches.length > 0) {
      return apiMatches.map((tpl) => ({ ...tpl, name: t(tpl.name), description: t(tpl.description) }))
    }
    return [
      { id: `${selectedTool}-formal`, name: t('Formal Padrão'), description: t('Estrutura clássica e margens oficiais') },
      { id: `${selectedTool}-simples`, name: t('Direto / Conciso'), description: t('Sem timbre · foco em leitura rápida') },
      { id: `${selectedTool}-timbre`, name: t('Com Timbre'), description: t('Cabeçalho institucional e rodapé') }
    ]
  }, [templates, selectedTool, locale])

  const activeJobsCount = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length
  const overlayTarget = resolveOverlayRoot(sdk)

  const templateGridPreviews = useMemo(
    () =>
      toolTemplates.map((tpl) => {
        const preview = buildTemplatePreviewPages(tpl, selectedTool, brandKit, false, locale)
        return {
          tpl,
          orientation: preview.orientation,
          svg: sanitizeSvgMarkup(preview.pages[0]?.svg || '')
        }
      }),
    [toolTemplates, selectedTool, brandKit, locale]
  )

  const sanitizedPreviewSvg = useMemo(() => {
    const svgs = activeArtifact?.previewSvgs
    if (!Array.isArray(svgs) || svgs.length === 0) return ''
    return sanitizeSvgMarkup(svgs[previewPageIdx] || svgs[0] || '')
  }, [activeArtifact?.id, activeArtifact?.currentVersion, activeArtifact?.previewSvgs, previewPageIdx])

  if (loading) {
    return (
      <div className="mdocs-root">
        <style>{DOCS_LAYOUT_CSS}</style>
        <div className="mdocs-scroll">
          <div className="mdocs-container animate-pulse">
            <div className="h-9 w-56 rounded-xl bg-card border border-border" />
            <div className="mdocs-projects-grid">
              <div className="h-36 rounded-2xl bg-card border border-border" />
              <div className="h-36 rounded-2xl bg-card border border-border" />
              <div className="h-36 rounded-2xl bg-card border border-border" />
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="mdocs-root">
      <style>{DOCS_LAYOUT_CSS}</style>
      <ErrorBoundary>

      {/* Left Studio Sidebar (shown only on top-level catalog/home views) */}
      {sidebarOpen && (view === 'projects' || view === 'models' || view === 'template_detail') && (
        <aside className="mdocs-sidebar">
          <div className="flex flex-col flex-1 min-h-0 gap-5">
            <div className="space-y-1">
              <div className="px-2.5 pb-1 flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                  {t("Estúdio")}
                </span>
                <button
                  onClick={() => setSidebarOpen(false)}
                  title={t("Ocultar barra lateral")}
                  aria-label={t("Ocultar barra lateral")}
                  className="p-1.5 -mr-1 rounded-lg text-text-muted hover:text-text hover:bg-input active:bg-input/80 flex items-center justify-center shrink-0 transition-colors"
                >
                  <IconPanelLeft size={16} />
                </button>
              </div>
              <button
                onClick={() => setView('projects')}
                title={t("Início")}
                className={`w-full h-8 px-2.5 rounded-lg text-xs flex items-center justify-between ${view === 'projects'
                  ? 'bg-card text-text font-medium border border-border'
                  : 'text-text-muted hover:text-text hover:bg-card/50'
                  }`}
              >
                <span className="flex items-center gap-2">
                  <span>🏠</span>
                  <span>{t("Início")}</span>
                </span>
                <span className="text-[11px] text-text-muted tabular-nums">{projects.length}</span>
              </button>
              <button
                onClick={() => setView('models')}
                title={t("Modelos")}
                className={`w-full h-8 px-2.5 rounded-lg text-xs flex items-center justify-between ${view === 'models' || view === 'template_detail'
                  ? 'bg-card text-text font-medium border border-border'
                  : 'text-text-muted hover:text-text hover:bg-card/50'
                  }`}
              >
                <span className="flex items-center gap-2">
                  <span>🗂️</span>
                  <span>{t("Modelos")}</span>
                </span>
                <span className="text-[11px] text-text-muted tabular-nums">{TOOL_CATALOG.length}</span>
              </button>
              {activeProject && (
                <button
                  onClick={() => setView('workspace')}
                  title={t("Workspace")}
                  className="w-full h-8 px-2.5 rounded-lg text-xs flex items-center justify-between text-text-muted hover:text-text hover:bg-card/50"
                >
                  <span className="flex items-center gap-2">
                    <span>✨</span>
                    <span>{t("Workspace")}</span>
                  </span>
                  <span className="text-[11px] text-text-muted tabular-nums">{artifacts.length}</span>
                </button>
              )}
            </div>

            <div className="space-y-1 flex flex-col flex-1 min-h-0">
              <div className="px-2.5 pb-1 flex items-center justify-between gap-1 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                <span>
                  {t("Recentes")}
                  {sortedProjects.length > 0 && (
                    <span className="ml-1.5 tabular-nums font-normal">
                      ({Math.min(sidebarRecentLimit, sortedProjects.length)}/{sortedProjects.length})
                    </span>
                  )}
                </span>
                {sortedProjects.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSidebarSelectMode((m) => !m)
                      setSelectedProjectIds([])
                    }}
                    className="text-[10px] font-medium normal-case tracking-normal text-accent hover:underline"
                  >
                    {sidebarSelectMode ? t('Cancelar') : t('Selecionar')}
                  </button>
                )}
              </div>

              {sidebarSelectMode && sortedProjects.length > 0 && (
                <div className="px-2 pb-1 flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedProjectIds.length === sortedProjects.length) {
                        setSelectedProjectIds([])
                      } else {
                        setSelectedProjectIds(sortedProjects.map((p) => p.id))
                      }
                    }}
                    className="h-6 px-2 rounded-md bg-input text-[10px] font-medium text-text hover:opacity-80"
                  >
                    {selectedProjectIds.length === sortedProjects.length ? t('Desmarcar') : t('Selecionar tudo')}
                  </button>
                  <button
                    type="button"
                    disabled={selectedProjectIds.length === 0 || confirmBusy}
                    onClick={() => {
                      if (selectedProjectIds.length === 0) return
                      setConfirmDialog({ kind: 'bulk_projects', projectIds: [...selectedProjectIds] })
                    }}
                    className="h-6 px-2 rounded-md bg-error/15 text-error text-[10px] font-semibold hover:bg-error/25 disabled:opacity-40 flex items-center gap-1"
                  >
                    <IconTrash size={11} />
                    <span>{t('Excluir ({count})', { count: selectedProjectIds.length })}</span>
                  </button>
                </div>
              )}

              {sortedProjects.length === 0 ? (
                <div className="px-2.5 py-1 text-[11px] text-text-muted">{t("Nenhum projeto ainda")}</div>
              ) : (
                <div
                  className="flex-1 min-h-0 overflow-y-auto space-y-0.5 pr-0.5"
                  onScroll={(e) => {
                    const el = e.currentTarget
                    if (
                      sidebarRecentLimit < sortedProjects.length &&
                      el.scrollTop + el.clientHeight >= el.scrollHeight - 24
                    ) {
                      setSidebarRecentLimit((n) => Math.min(sortedProjects.length, n + 6))
                    }
                  }}
                >
                  {sortedProjects.slice(0, sidebarRecentLimit).map((p) => {
                    const isChecked = selectedProjectIds.includes(p.id)
                    return (
                      <button
                        key={p.id}
                        onClick={() => {
                          if (sidebarSelectMode) {
                            setSelectedProjectIds((prev) =>
                              prev.includes(p.id) ? prev.filter((id) => id !== p.id) : [...prev, p.id]
                            )
                            return
                          }
                          void openProject(p)
                        }}
                        onContextMenu={(e) => {
                          if (!sidebarSelectMode) openProjectContextMenu(e, p)
                        }}
                        title={p.name}
                        className={`w-full h-8 px-2.5 rounded-lg text-xs flex items-center gap-2 text-left shrink-0 ${sidebarSelectMode && isChecked
                          ? 'bg-accent/10 text-accent font-medium'
                          : 'text-text-muted hover:text-text hover:bg-card/50'
                          }`}
                      >
                        {sidebarSelectMode ? (
                          <span
                            className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${isChecked
                              ? 'bg-accent border-accent text-bg'
                              : 'border-border bg-input text-transparent'
                              }`}
                          >
                            <IconCheck size={10} />
                          </span>
                        ) : (
                          <span className="shrink-0">{PROFILE_EMOJIS[p.profile] || '📓'}</span>
                        )}
                        <span className="truncate flex-1">{p.name}</span>
                        {!sidebarSelectMode && p.pinned && (
                          <span className="text-[10px] shrink-0" title={t("Fixado no topo")}>📌</span>
                        )}
                      </button>
                    )
                  })}
                  {sidebarRecentLimit < sortedProjects.length && (
                    <div className="px-2.5 py-1.5 text-[10px] text-text-muted text-center">
                      {t("Role para carregar mais...")}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </aside>
      )}

      {/* Main Content Area */}
      <div className="mdocs-main">
        {/* Global Top Bar (adapts cleanly to Home vs Workspace vs Export) */}
        <header className="mdocs-topbar">
          <div className="flex items-center gap-3 min-w-0">
            {!sidebarOpen && (view === 'projects' || view === 'models' || view === 'template_detail') && (
              <button
                onClick={() => setSidebarOpen(true)}
                title={t("Mostrar barra lateral")}
                aria-label={t("Mostrar barra lateral")}
                className="p-2 rounded-lg text-text-muted/60 hover:text-text hover:bg-input active:bg-input/80 flex items-center justify-center shrink-0 transition-colors"
              >
                <IconPanelLeft size={18} />
              </button>
            )}
            {view !== 'projects' && (
              <button
                onClick={() => {
                  if (view === 'export' || view === 'generating') setView('workspace')
                  else if (view === 'template_detail') setView('models')
                  else setView('projects')
                }}
                title={t("Voltar")}
                className="h-7 px-1 text-xs font-medium text-text-muted hover:text-text flex items-center gap-1 shrink-0 transition-colors"
              >
                <IconChevronLeft size={14} />
                <span>{t("Voltar")}</span>
              </button>
            )}
            <div className="min-w-0 flex items-center gap-2.5">
              {view !== 'workspace' && (
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 32 32"
                  fill="none"
                  aria-hidden="true"
                  className="shrink-0 drop-shadow-sm"
                >
                  <defs>
                    <linearGradient id="mdocsFolioBack" x1="4" y1="4" x2="24" y2="28" gradientUnits="userSpaceOnUse">
                      <stop offset="0%" stopColor="#0EA5E9" />
                      <stop offset="100%" stopColor="#0D9488" />
                    </linearGradient>
                    <linearGradient id="mdocsFolioFront" x1="6" y1="7" x2="24" y2="29" gradientUnits="userSpaceOnUse">
                      <stop offset="0%" stopColor="#2DD4BF" />
                      <stop offset="55%" stopColor="#0EA5E9" />
                      <stop offset="100%" stopColor="#0284C7" />
                    </linearGradient>
                    <linearGradient id="mdocsPenNib" x1="16" y1="3" x2="29" y2="19" gradientUnits="userSpaceOnUse">
                      <stop offset="0%" stopColor="#FDE047" />
                      <stop offset="55%" stopColor="#F59E0B" />
                      <stop offset="100%" stopColor="#EA580C" />
                    </linearGradient>
                  </defs>
                  <rect x="4" y="5" width="17" height="22" rx="4" transform="rotate(-7 12.5 16)" fill="url(#mdocsFolioBack)" opacity="0.5" />
                  <rect x="6" y="6" width="18" height="22" rx="4.2" fill="url(#mdocsFolioFront)" />
                  <rect x="9.5" y="10.5" width="7.5" height="2.4" rx="1.2" fill="#FFFFFF" />
                  <rect x="9.5" y="15" width="11" height="2" rx="1" fill="#E0F2FE" />
                  <rect x="9.5" y="18.8" width="8" height="2" rx="1" fill="#BAE6FD" />
                  <path
                    d="M26.8 3.6C27.9 4.7 27.9 6.5 26.8 7.6L17.9 16.5L13.5 17.7L14.7 13.3L23.6 4.4C24.7 3.3 26.5 3.3 26.8 3.6Z"
                    fill="url(#mdocsPenNib)"
                  />
                  <path d="M24.2 5.2L16.3 13.1" stroke="#FEF9C3" strokeWidth="1.1" strokeLinecap="round" />
                  <path
                    d="M11 23.2L11.7 25L13.5 25.7L11.7 26.4L11 28.2L10.3 26.4L8.5 25.7L10.3 25L11 23.2Z"
                    fill="#FDE047"
                  />
                </svg>
              )}
              <div className="min-w-0">
                {view === 'workspace' && activeProject && editingTitle ? (
                  <input
                    autoFocus
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onBlur={() => {
                      setEditingTitle(false)
                      if (titleDraft.trim() && titleDraft.trim() !== activeProject.name) {
                        void saveProjectTitle(activeProject.id, titleDraft)
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        setEditingTitle(false)
                        if (titleDraft.trim() && titleDraft.trim() !== activeProject.name) {
                          void saveProjectTitle(activeProject.id, titleDraft)
                        }
                      } else if (e.key === 'Escape') {
                        setEditingTitle(false)
                      }
                    }}
                    className="h-8 px-2.5 rounded-lg bg-input border border-accent text-base font-semibold text-text focus:outline-none"
                  />
                ) : (
                  <h1
                    className={`mdocs-demo-brand-title font-extrabold truncate ${view === 'workspace' && activeProject ? 'text-text' : ''
                      }`}
                  >
                    {view === 'workspace' && activeProject ? (
                      <button
                        type="button"
                        onClick={() => {
                          setTitleDraft(activeProject.name || '')
                          setEditingTitle(true)
                        }}
                        title={t('Clique para renomear o projeto')}
                        aria-label={t('Clique para renomear o projeto')}
                        className="max-w-full truncate text-left hover:text-accent transition-colors"
                      >
                        {activeProject.name}
                      </button>
                    ) : view === 'models' ? (
                      <span className="mdocs-demo-title-grad">{t('Modelos e Formatos')}</span>
                    ) : view === 'template_detail' ? (
                      <span className="mdocs-demo-title-grad">{activeToolSpec.label}</span>
                    ) : view === 'export' && activeArtifact ? (
                      <span className="mdocs-demo-title-grad">{activeArtifact.title}</span>
                    ) : (
                      <>
                        <span className="mdocs-demo-title-grad">MomAI Docs</span>{' '}
                        <span className="mdocs-demo-serif-em">Studio</span>
                      </>
                    )}
                  </h1>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">

            {view === 'workspace' && activeProject ? (
              <>
                <button
                  type="button"
                  onClick={() => setModal('queue')}
                  aria-label={t("Fila de tarefas")}
                  className="h-8 px-2.5 rounded-lg text-xs text-text-muted hover:text-text hover:bg-input/60 flex items-center gap-1.5 transition-colors"
                  title={t("Fila de tarefas")}
                >
                  <IconClock size={13} />
                  <span className="tabular-nums">{activeJobsCount}</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setModal('queue')}
                  aria-label={t("Fila de tarefas")}
                  className="h-8 px-2.5 rounded-lg text-xs text-text-muted hover:text-text hover:bg-input/60 flex items-center gap-1.5 transition-colors"
                  title={t("Fila de tarefas")}
                >
                  <IconClock size={13} />
                  <span className="tabular-nums">{activeJobsCount}</span>
                </button>
                <button
                  onClick={() => void createInstantProject()}
                  title={t("Criar novo projeto")}
                  className="mdocs-demo-btn-primary h-8 px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5"
                >
                  <IconPlus size={13} />
                  <span>{t("Novo projeto")}</span>
                </button>
              </>
            )}
          </div>
        </header>

        {errorBanner && (
          <div role="alert" className="shrink-0 bg-error/10 border-b border-error/25 px-6 py-2 text-xs text-error flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className={errorBannerExpanded ? 'break-words whitespace-pre-wrap' : 'truncate'}>{errorBanner}</div>
              {errorBanner.length > 120 && (
                <button
                  type="button"
                  onClick={() => setErrorBannerExpanded((v) => !v)}
                  aria-expanded={errorBannerExpanded}
                  className="text-[10px] font-semibold underline hover:opacity-80"
                >
                  {errorBannerExpanded ? t('Ver menos') : t('Ver detalhes')}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  const text = errorBanner
                  const copy = async () => {
                    try {
                      if (sdk.clipboard?.writeText) await sdk.clipboard.writeText(text)
                      else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text)
                    } catch {
                      // ignore clipboard failures
                    }
                  }
                  void copy()
                }}
                title={t('Copiar')}
                aria-label={t('Copiar')}
                className="hover:opacity-80"
              >
                <IconFileText size={13} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setErrorBanner(null)
                  setErrorBannerExpanded(false)
                }}
                title={t("Fechar aviso")}
                aria-label={t("Fechar aviso")}
                className="shrink-0 hover:opacity-80"
              >
                <IconX size={14} />
              </button>
            </div>
          </div>
        )}

        {/* ── TELA 01: HOME (TODOS OS MODELOS) ────────────────────────────────── */}
        {view === 'projects' && (
          <main ref={homeScrollRef} className="mdocs-scroll mdocs-demo-marketing">
            <div className="mdocs-container">
              <section className="space-y-3">
                <div className="relative">
                  <input
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder={t('Buscar modelos...')}
                    aria-label={t('Buscar modelos...')}
                    className="w-full h-9 pl-3.5 pr-8 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted focus:outline-none focus:border-accent"
                  />
                  {modelSearch && (
                    <button
                      type="button"
                      onClick={() => setModelSearch('')}
                      title={t('Limpar')}
                      aria-label={t('Limpar')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text"
                    >
                      <IconX size={13} />
                    </button>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-baseline gap-2">
                    <h2 className="mdocs-demo-display text-base font-extrabold">
                      <span className="mdocs-demo-title-grad">{t('Todos os modelos ({count})', { count: filteredTools.length })}</span>
                    </h2>
                    <span className="text-[11px] text-text-muted hidden sm:inline">{t("Escolha um formato para iniciar um novo material")}</span>
                  </div>
                  <div className="flex items-center gap-1 flex-wrap">
                    {TOOL_CATEGORIES.map((cat) => (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setModelCategory(cat.id)}
                        aria-pressed={modelCategory === cat.id}
                        className={`h-6 px-2 rounded-md text-[11px] transition-colors ${modelCategory === cat.id
                          ? 'bg-card border border-border text-text font-medium'
                          : 'text-text-muted hover:text-text hover:bg-card/50'
                          }`}
                      >
                        {t(cat.label)}
                      </button>
                    ))}
                  </div>
                </div>

                {filteredTools.length === 0 ? (
                  <div className="py-10 text-center text-xs text-text-muted">
                    {t('Nenhum modelo encontrado para essa busca.')}
                  </div>
                ) : (
                  <div className="mdocs-featured-grid">
                    {filteredTools.map((tool) => (
                      <ModelCard
                        key={tool.id}
                        tool={tool}
                        onClick={() => void startFromTool(tool)}
                      />
                    ))}
                  </div>
                )}
              </section>
            </div>
          </main>
        )}

        {/* ── TELA 02: MODELOS ──────────────────────────────────────────────────── */}
        {view === 'models' && (
          <main className="mdocs-scroll">
            <div className="mdocs-container">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1 flex-wrap">
                  {TOOL_CATEGORIES.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setModelCategory(cat.id)}
                      aria-pressed={modelCategory === cat.id}
                      className={`h-6 px-2 rounded-md text-[11px] transition-colors ${modelCategory === cat.id
                        ? 'bg-card border border-border text-text font-medium'
                        : 'text-text-muted hover:text-text hover:bg-card/50'
                        }`}
                    >
                      {t(cat.label)}
                    </button>
                  ))}
                </div>
                <div className="relative w-56 max-w-full">
                  <input
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder={t('Buscar modelos...')}
                    aria-label={t('Buscar modelos...')}
                    className="w-full h-7 pl-2.5 pr-7 rounded-lg bg-input border border-border text-[11px] text-text placeholder:text-text-muted focus:outline-none focus:border-accent"
                  />
                  {modelSearch && (
                    <button
                      type="button"
                      onClick={() => setModelSearch('')}
                      title={t('Limpar')}
                      aria-label={t('Limpar')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-text"
                    >
                      <IconX size={11} />
                    </button>
                  )}
                </div>
              </div>

              <div className="mdocs-featured-grid">
                {filteredTools.map((tool) => (
                  <ModelCard
                    key={tool.id}
                    tool={tool}
                    onClick={() => {
                      setSelectedTool(tool.id)
                      setSelectedTemplate('')
                      setView('template_detail')
                    }}
                    emojiClassName="text-lg leading-none mdocs-emoji drop-shadow-sm"
                    titleClassName="text-sm font-semibold text-white"
                  />
                ))}
              </div>
            </div>
          </main>
        )}

        {/* ── TELA 03: DETALHE DO TEMPLATE ──────────────────────────────────────── */}
        {view === 'template_detail' && (
          <main className="mdocs-scroll">
            <div className="mdocs-container">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div className="space-y-1">
                  <h2 className="text-lg font-semibold text-text">{activeToolSpec.label}</h2>
                  <p className="text-xs text-text-muted">{activeToolSpec.specLine}</p>
                </div>
                <button
                  onClick={() => void startFromTool(activeToolSpec)}
                  className="h-9 px-4 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 flex items-center gap-2"
                >
                  <IconSparkles size={14} />
                  <span>{activeProject ? t('Usar no projeto atual') : t('Criar projeto com este modelo')}</span>
                </button>
              </div>

              <div className="mdocs-templates-grid">
                {templateGridPreviews.map(({ tpl, orientation, svg }, idx) => {
                  const isSel = selectedTemplate ? selectedTemplate === tpl.id : idx === 0
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setSelectedTemplate(tpl.id)}
                      aria-pressed={isSel}
                      className={`text-left rounded-2xl bg-card border p-5 flex flex-col items-center gap-4 transition-all ${isSel ? 'border-accent ring-1 ring-accent/30' : 'border-border hover:border-accent/50'
                        }`}
                    >
                      <div
                        className={`w-full overflow-hidden rounded-xl border bg-bg ${orientation === 'landscape' ? 'aspect-video' : 'max-w-[165px] aspect-[595/842]'
                          } ${isSel ? 'border-accent' : 'border-border'}`}
                        dangerouslySetInnerHTML={{ __html: svg }}
                      />
                      <div className="w-full flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-text truncate">{tpl.name}</div>
                          <div className="text-[11px] text-text-muted truncate">
                            {tpl.description || activeToolSpec.formats.join(' · ').toUpperCase()}
                          </div>
                        </div>
                        <div
                          className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 ${isSel ? 'bg-accent text-bg' : 'border border-border bg-input text-transparent'
                            }`}
                        >
                          <IconCheck size={12} />
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>
          </main>
        )}

        {/* ── TELA 04: WORKSPACE RESPONSIVO (3 PAINÉIS FLEX) ────────────────────── */}
        {view === 'workspace' && activeProject && (
          <div className="flex-1 flex flex-col min-h-0 overflow-hidden mdocs-demo-marketing">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".pdf,.docx,.xlsx,.pptx,.txt,.md,.markdown"
              className="hidden"
              onChange={(e) => void handleFileDrop(e.target.files)}
            />

            {/* Mobile / Windowed Switcher */}
            <div className="mdocs-ws-mobile-tabs">
              {[
                { id: 'sources', label: t('Fontes ({count})', { count: sources.length }) },
                { id: 'chat', label: t('Chat') },
                { id: 'studio', label: t('Estúdio ({count})', { count: artifacts.length }), cls: 'mdocs-ws-tab-studio' }
              ].map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setMobilePanel(tab.id as any)}
                  className={`flex-1 h-8 rounded-lg text-xs font-medium transition-colors ${tab.cls || ''} ${mobilePanel === tab.id ? 'bg-card border border-border text-text' : 'text-text-muted'
                    }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="mdocs-ws-body">
              <div className={`mdocs-ws-primary ${mobilePanel === 'studio' ? 'mdocs-ws-hidden-mobile' : ''}`}>
                <div className="mdocs-ws-windowed-tabs">
                  {[
                    { id: 'sources', label: t('Fontes ({count})', { count: sources.length }) },
                    { id: 'chat', label: t('Chat') }
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      onClick={() => setMobilePanel(tab.id as any)}
                      className={`flex-1 h-7 rounded-lg text-xs font-medium transition-colors ${(mobilePanel === 'sources' ? tab.id === 'sources' : tab.id === 'chat')
                        ? 'bg-card text-text shadow-glass-sm'
                        : 'text-text-muted hover:text-text'
                        }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <div className="mdocs-ws-sources-topbar">
                  <div className="relative flex items-center gap-2 min-w-0">
                    <button
                      type="button"
                      onClick={() => setSourcesPopoverOpen((v) => !v)}
                      className="h-7 px-2.5 rounded-lg bg-card border border-border hover:border-accent/50 flex items-center gap-1.5 text-[11px] font-medium text-text transition-colors"
                      title={t("Ver fontes selecionadas")}
                    >
                      <IconFileText size={12} className="text-accent shrink-0" />
                      <span className="uppercase tracking-wider text-[10px] font-semibold text-text-muted">
                        {t("Fontes")}
                      </span>
                      <span className="px-1.5 py-0.2 rounded bg-input text-[10px] font-semibold text-text tabular-nums">
                        {sources.length}
                      </span>
                      <svg
                        className={`w-3 h-3 text-text-muted transition-transform ${sourcesPopoverOpen ? 'rotate-180' : ''}`}
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="6 9 12 15 18 9" />
                      </svg>
                    </button>

                    {sourcesPopoverOpen && (
                      <>
                        <div
                          className="fixed inset-0 z-20"
                          onClick={() => setSourcesPopoverOpen(false)}
                        />
                        <div
                          style={{ top: 'calc(100% + 6px)', left: 0 }}
                          className="absolute z-30 w-60 max-h-48 overflow-y-auto rounded-xl bg-card border border-border shadow-glass-sm p-1.5 space-y-0.5"
                        >
                          {sources.length === 0 ? (
                            <div className="px-2 py-2 text-center text-[11px] text-text-muted">
                              {t("Nenhuma fonte adicionada")}
                            </div>
                          ) : (
                            sources.map((src) => (
                              <div
                                key={src.id}
                                title={`${src.title} (${src.kind} · ${src.chunkCount ?? 1} ${t("trechos")})`}
                                className="group flex items-center justify-between gap-1.5 px-2 py-1 rounded-lg hover:bg-input/70 transition-colors"
                              >
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span
                                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${src.active !== false ? 'bg-accent' : 'bg-text-muted/40'}`}
                                    aria-hidden="true"
                                  />
                                  <span className="text-[11px] font-medium text-text truncate">
                                    {src.title}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDialog({ kind: 'source', sourceId: src.id, sourceTitle: src.title })}
                                  title={t("Remover fonte")}
                                  aria-label={t("Remover fonte")}
                                  className="opacity-60 group-hover:opacity-100 focus-visible:opacity-100 p-0.5 rounded text-text-muted hover:text-error shrink-0"
                                >
                                  <IconX size={10} />
                                </button>
                              </div>
                            ))
                          )}
                        </div>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      title={t("Adicionar arquivos")}
                      className="h-7 px-2 rounded-lg bg-card border border-border text-[11px] font-medium text-text hover:border-accent/50 flex items-center gap-1"
                    >
                      <IconUpload size={11} />
                      <span>{t("Arquivo")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAddLinkKind('url')
                        setModal('add_link')
                      }}
                      title={t("URL / YouTube")}
                      className="h-7 px-2 rounded-lg bg-card border border-border text-[11px] font-medium text-text hover:border-accent/50 flex items-center gap-1"
                    >
                      <IconGlobe size={11} />
                      <span>{t('Link')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAddLinkKind('text')
                        setModal('add_link')
                      }}
                      title={t("Colar texto")}
                      className="h-7 px-2 rounded-lg bg-card border border-border text-[11px] font-medium text-text hover:border-accent/50 flex items-center gap-1"
                    >
                      <IconFileText size={11} />
                      <span>{t("Texto")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setModal('discover')}
                      title={t("Descobrir")}
                      className="h-7 px-2 rounded-lg bg-accent/15 text-accent text-[11px] font-semibold hover:bg-accent/25 flex items-center gap-1"
                    >
                      <IconSparkles size={11} />
                      <span>{t("Descobrir")}</span>
                    </button>
                  </div>
                </div>
                <div className="mdocs-ws-primary-panels">
                  {/* Painel Esquerdo: FONTES */}
                  <section
                    className={`mdocs-ws-left ${mobilePanel !== 'sources' ? 'mdocs-ws-hidden-mobile mdocs-ws-hidden-windowed' : ''}`}
                  >
                    <div className="px-4 py-3 flex items-center justify-between shrink-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">{t("Fontes")}</span>
                        <span className="px-1.5 py-0.5 rounded-md bg-input text-[10px] font-semibold text-text tabular-nums">
                          {loadingProjectData && sources.length === 0 ? '…' : sources.length}
                        </span>
                      </div>
                      <button
                        onClick={() => setModal('discover')}
                        title={t("Descobrir fontes")}
                        className="text-[11px] text-accent hover:underline"
                      >
                        {t("Descobrir")}
                      </button>
                    </div>

                    <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                      {sources.map((s) => (
                        <div
                          key={s.id}
                          title={s.title}
                          className="group p-2.5 rounded-xl bg-card hover:bg-input flex items-start justify-between gap-2 transition-colors"
                        >
                          <div className="flex items-start gap-2.5 min-w-0">
                            <div
                              className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${s.kind === 'url' || s.kind === 'youtube' ? 'mdocs-tint-blue' : 'mdocs-tint-green'
                                }`}
                            >
                              {s.kind === 'url' || s.kind === 'youtube' ? <IconGlobe size={13} /> : <IconFileText size={13} />}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <div className="text-xs font-medium text-text truncate">{s.title}</div>
                                {isPendingSourceStatus(s.status) && (
                                  <span
                                    className="w-2.5 h-2.5 rounded-full border-2 border-accent border-t-transparent animate-spin shrink-0"
                                    title={t('Processando...')}
                                    aria-label={t('Processando...')}
                                  />
                                )}
                              </div>
                              <div className="text-[10px] text-text-muted uppercase">
                                {s.kind} · {s.chunkCount ?? 1} {t("trechos")}
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setConfirmDialog({ kind: 'source', sourceId: s.id, sourceTitle: s.title })}
                            className="opacity-60 group-hover:opacity-100 focus-visible:opacity-100 p-1 rounded text-text-muted hover:text-error"
                            title={t("Remover fonte")}
                            aria-label={t("Remover fonte")}
                          >
                            <IconTrash size={12} />
                          </button>
                        </div>
                      ))}

                      {suggestions.length > 0 && (
                        <div className="p-2.5 rounded-xl bg-accent/10 border border-accent/25 space-y-2">
                          <div className="text-[11px] font-semibold text-accent">{t("Sugestões encontradas")}</div>
                          {suggestions.map((sug) => (
                            <div key={sug.id} className="p-2 rounded-lg bg-card border border-border space-y-1.5">
                              <div className="text-[11px] font-medium text-text line-clamp-2">{sug.title}</div>
                              {sug.snippet && (
                                <div className="text-[10px] text-text-muted line-clamp-2">{sug.snippet}</div>
                              )}
                              <button
                                disabled={approvingSuggestionKeys.includes(String(sug.id || sug.url || ''))}
                                onClick={() => void approveSuggestion(sug)}
                                className="px-2 py-1 rounded bg-accent text-bg text-[10px] font-semibold disabled:opacity-50"
                              >
                                {approvingSuggestionKeys.includes(String(sug.id || sug.url || '')) ? t('Adicionando...') : t("Importar fonte")}
                              </button>
                            </div>
                          ))}
                        </div>
                      )}

                      <button
                        type="button"
                        onDragOver={(e) => {
                          e.preventDefault()
                          setDragOver(true)
                        }}
                        onDragLeave={() => setDragOver(false)}
                        onDrop={(e) => {
                          e.preventDefault()
                          setDragOver(false)
                          void handleFileDrop(e.dataTransfer.files)
                        }}
                        onClick={() => fileInputRef.current?.click()}
                        className={`w-full rounded-xl border border-dashed p-4 text-center cursor-pointer transition-colors space-y-1 ${dragOver ? 'border-accent bg-accent/10' : 'border-border bg-card/40 hover:bg-card'
                          }`}
                      >
                        <IconUpload size={16} className="mx-auto text-text-muted" />
                        <span className="block text-xs font-medium text-text">{t("Adicionar arquivos")}</span>
                        <span className="block text-[10px] text-text-muted">{t("PDF, DOCX, XLSX, PPTX, TXT")}</span>
                      </button>

                      <div className="grid grid-cols-2 gap-2">
                        <button
                          onClick={() => {
                            setAddLinkKind('url')
                            setAddLinkValue('')
                            setModal('add_link')
                          }}
                          title={t("Adicionar URL ou vídeo do YouTube")}
                          className="h-8 px-2 rounded-lg border border-border bg-card text-[11px] text-text hover:bg-input flex items-center justify-center gap-1.5"
                        >
                          <IconGlobe size={12} />
                          <span>{t("URL / YouTube")}</span>
                        </button>
                        <button
                          onClick={() => {
                            setAddLinkKind('text')
                            setAddLinkValue('')
                            setModal('add_link')
                          }}
                          title={t("Colar texto como fonte")}
                          className="h-8 px-2 rounded-lg border border-border bg-card text-[11px] text-text hover:bg-input flex items-center justify-center gap-1.5"
                        >
                          <IconFileText size={12} />
                          <span>{t("Colar texto")}</span>
                        </button>
                      </div>
                    </div>
                  </section>

                  {/* Painel Central: CHAT COM AS FONTES */}
                  <section
                    className={`mdocs-ws-center ${mobilePanel !== 'chat' ? 'mdocs-ws-hidden-mobile' : ''} ${mobilePanel === 'sources' ? 'mdocs-ws-hidden-windowed' : ''}`}
                  >
                    <div className="flex-1 overflow-y-auto p-6">
                      <div className="max-w-3xl mx-auto w-full space-y-4 h-full flex flex-col">
                        {chatMessages.length === 0 ? (
                          <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-3">
                            <div className="w-11 h-11 rounded-2xl bg-card border border-border flex items-center justify-center text-accent">
                              <IconSparkles size={20} />
                            </div>
                            <div className="space-y-1">
                              <h2 className="mdocs-demo-display text-base font-extrabold">
                                <span className="mdocs-demo-title-grad">{t("Converse com as suas fontes")}</span>
                              </h2>
                              <p className="text-xs text-text-muted leading-relaxed">
                                {t("Faça perguntas com citações rastreáveis ou escolha um formato no painel Estúdio ao lado para gerar seu documento.")}
                              </p>
                            </div>
                          </div>
                        ) : (
                          chatMessages.map((m, idx) => (
                            <div key={m.id || `msg-${idx}`} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                              <div
                                className={`text-xs leading-relaxed ${m.role === 'user'
                                  ? 'max-w-[85%] rounded-2xl px-4 py-3 bg-accent text-bg font-medium'
                                  : 'max-w-[92%] py-1 text-text'
                                  }`}
                              >
                                {m.role === 'user' && m.attachments && m.attachments.length > 0 && (
                                  <div className="mb-1.5 flex flex-wrap gap-1.5">
                                    {m.attachments.map((att, aIdx) =>
                                      att.isImage && att.base64 ? (
                                        <img
                                          key={aIdx}
                                          src={att.base64}
                                          alt={att.name}
                                          className="w-16 h-16 rounded-lg object-cover border border-white/20"
                                        />
                                      ) : (
                                        <span key={aIdx} className="px-2 py-0.5 rounded-md bg-black/20 text-[10px]">
                                          📎 {att.name}
                                        </span>
                                      )
                                    )}
                                  </div>
                                )}
                                {m.streaming && !m.text ? (
                                  <div className="flex items-center gap-1.5 py-1 text-text-muted">
                                    <span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse" />
                                    <span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse" style={{ animationDelay: '0.15s' }} />
                                    <span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse" style={{ animationDelay: '0.3s' }} />
                                  </div>
                                ) : m.role === 'assistant' ? (
                                  <div className="space-y-2">
                                    {m.stopped && m.id && (
                                      <div className="flex items-center gap-2">
                                        {m.query && (
                                          <button
                                            type="button"
                                            onClick={() => void resumeChatMessage(m.id!, m.query!)}
                                            title={t("Continuar resposta")}
                                            aria-label={t("Continuar resposta")}
                                            className="w-6 h-6 rounded-lg bg-accent/15 text-accent hover:bg-accent/25 flex items-center justify-center transition-colors"
                                          >
                                            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                              <path d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
                                            </svg>
                                          </button>
                                        )}
                                        <span className="text-[10px] text-text-muted">{t("Resposta interrompida")}</span>
                                      </div>
                                    )}
                                    <ChatMarkdown text={m.text || ''} />
                                    {m.generation && (() => {
                                      const activeGen = generatingItems.find((g) => g.id === m.generation!.requestId)
                                      const finishedArt = m.generation.artifactId
                                        ? artifacts.find((a) => a.id === m.generation!.artifactId)
                                        : undefined
                                      if (activeGen) {
                                        return (
                                          <div className="w-full max-w-sm p-2.5 rounded-xl bg-card border border-border/60 flex items-center justify-between gap-2.5 mt-2">
                                            <div className="flex items-center gap-2.5 min-w-0">
                                              <div className="w-7 h-7 rounded-lg bg-accent/15 flex items-center justify-center text-sm mdocs-emoji shrink-0">
                                                {activeGen.emoji}
                                              </div>
                                              <div className="min-w-0">
                                                <div className="text-xs font-semibold text-text truncate" title={activeGen.label}>
                                                  {activeGen.label}
                                                </div>
                                                <div className="text-[10px] text-text-muted truncate">
                                                  {activeGen.status === 'running'
                                                    ? `${activeGen.percent ?? 5}% · ${activeGen.stageDetail || t('Na fila...')}`
                                                    : t('Parado')}
                                                </div>
                                              </div>
                                            </div>
                                            {activeGen.status === 'running' ? (
                                              <div className="flex items-center gap-2 shrink-0">
                                                <span
                                                  className="w-4 h-4 rounded-full border-2 border-accent/25 border-t-accent animate-spin shrink-0"
                                                  aria-label={t('Gerando')}
                                                />
                                                <button
                                                  type="button"
                                                  onClick={() => stopGeneratingItem(activeGen.id)}
                                                  title={t('Parar geração')}
                                                  aria-label={t('Parar geração')}
                                                  className="w-6 h-6 rounded-lg bg-accent/15 text-accent hover:bg-accent/25 flex items-center justify-center shrink-0 transition-colors"
                                                >
                                                  <span className="w-2.5 h-2.5 rounded-[2px] bg-current" />
                                                </button>
                                              </div>
                                            ) : (
                                              <button
                                                type="button"
                                                onClick={() => void resumeGeneratingItem(activeGen)}
                                                title={t('Continuar geração')}
                                                className="px-2 py-0.5 rounded-md bg-accent/15 text-accent hover:bg-accent/25 text-[10px] font-semibold shrink-0 transition-colors"
                                              >
                                                {t('Continuar')}
                                              </button>
                                            )}
                                          </div>
                                        )
                                      }
                                      if (finishedArt) {
                                        return (
                                          <button
                                            type="button"
                                            onClick={() => openArtifactItem(finishedArt)}
                                            className="w-full max-w-sm text-left p-2.5 rounded-xl bg-card border border-border/60 hover:bg-input/60 flex items-center justify-between gap-2.5 mt-2 transition-colors cursor-pointer"
                                          >
                                            <div className="flex items-center gap-2.5 min-w-0">
                                              <div className="w-7 h-7 rounded-lg bg-accent/15 flex items-center justify-center text-sm mdocs-emoji shrink-0">
                                                {m.generation.emoji}
                                              </div>
                                              <div className="min-w-0">
                                                <div className="text-xs font-semibold text-text truncate" title={finishedArt.title || m.generation.label}>
                                                  {finishedArt.title || m.generation.label}
                                                </div>
                                                <div className="text-[10px] text-accent truncate">
                                                  100% · {t('Concluído')}
                                                </div>
                                              </div>
                                            </div>
                                            <span className="text-[10px] font-medium text-text-muted shrink-0">
                                              {t('Abrir')}
                                            </span>
                                          </button>
                                        )
                                      }
                                      return null
                                    })()}
                                  </div>
                                ) : (
                                  <div className="whitespace-pre-wrap">{m.text}</div>
                                )}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 p-4 bg-bg">
                      <div className="max-w-3xl mx-auto w-full space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {[
                              { label: t('Resumir as fontes'), extra: false },
                              { label: t('Pontos principais'), extra: false },
                              { label: t('Listar citações'), extra: true }
                            ].map((chip) => (
                              <button
                                key={chip.label}
                                type="button"
                                disabled={chatBusy}
                                onClick={() => void handleChatAsk(undefined, chip.label)}
                                className={`h-7 px-2.5 rounded-lg bg-input/70 text-[11px] text-text-muted hover:text-text hover:bg-input transition-colors disabled:opacity-40 ${chip.extra ? 'mdocs-chat-chip-extra' : ''}`}
                              >
                                {chip.label}
                              </button>
                            ))}
                          </div>
                          {chatMessages.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                applyChatMessages([])
                                if (activeProjectIdRef.current) {
                                  const chatKey = `chat_${String(activeProjectIdRef.current).replace(/[^a-zA-Z0-9_-]/g, '_')}`
                                  void sdk.storage?.delete?.(chatKey)?.catch?.(() => { })
                                }
                              }}
                              className="h-7 px-2.5 rounded-lg text-[11px] text-text-muted hover:text-text hover:bg-input/70 transition-colors shrink-0"
                              title={t("Limpar conversa e iniciar novo chat")}
                            >
                              {t("Novo chat")}
                            </button>
                          )}
                        </div>

                        <form
                          onSubmit={(e) => void handleChatAsk(e)}
                          onDragOver={(e) => {
                            e.preventDefault()
                          }}
                          onDrop={(e) => {
                            e.preventDefault()
                            if (e.dataTransfer.files?.length) {
                              void addChatAttachmentsFromFiles(e.dataTransfer.files)
                            }
                          }}
                          className="rounded-2xl bg-card border border-border p-2.5 space-y-2 focus-within:border-accent"
                        >
                          {chatAttachments.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 px-1">
                              {chatAttachments.map((att) => (
                                <div
                                  key={att.id}
                                  className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-input text-[11px] text-text max-w-[180px]"
                                >
                                  {att.isImage ? (
                                    <img src={att.base64} alt={att.name} className="w-4 h-4 rounded object-cover shrink-0" />
                                  ) : (
                                    <span className="shrink-0">📄</span>
                                  )}
                                  <span className="truncate">{att.name}</span>
                                  <button
                                    type="button"
                                    onClick={() => setChatAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                                    className="text-text-muted hover:text-error shrink-0"
                                    title={t("Remover anexo")}
                                    aria-label={t("Remover anexo")}
                                  >
                                    <IconX size={11} />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => chatAttachInputRef.current?.click()}
                              className="h-8 w-8 rounded-full flex items-center justify-center shrink-0 text-text-muted hover:text-text hover:bg-input transition-colors"
                              title={t("Anexar arquivos ou imagens")}
                              aria-label={t("Anexar arquivos ou imagens")}
                            >
                              <IconPaperclip size={15} />
                            </button>
                            <input
                              ref={chatAttachInputRef}
                              type="file"
                              multiple
                              accept="image/*,.pdf,.docx,.pptx,.xlsx,.csv,.txt,.md"
                              className="hidden"
                              onChange={(e) => {
                                if (e.target.files?.length) {
                                  void addChatAttachmentsFromFiles(e.target.files)
                                  e.target.value = ''
                                }
                              }}
                            />
                            <AutocompleteTextarea
                              aria-label={t("Pergunte às fontes do projeto...")}
                              value={chatQuery}
                              onValueChange={setChatQuery}
                              onPaste={(e) => {
                                const files = e.clipboardData?.files
                                if (files && files.length > 0) {
                                  e.preventDefault()
                                  void addChatAttachmentsFromFiles(files)
                                }
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.shiftKey) {
                                  e.preventDefault()
                                  void handleChatAsk()
                                }
                              }}
                              rows={1}
                              placeholder={t("Pergunte às fontes do projeto...")}
                              wrapperClassName="relative flex-1 min-w-0 flex items-center"
                              overlayPaddingClassName="px-1 py-1 text-xs leading-5"
                              className="resize-none text-xs leading-5 text-text placeholder:text-text-muted focus:outline-none px-1 py-1"
                            />
                            {(() => {
                              const streamingChatMsg = chatMessages.find((m) => m.streaming && m.id)
                              if (streamingChatMsg?.id) {
                                return (
                                  <button
                                    type="button"
                                    onClick={() => stopChatMessage(streamingChatMsg.id!)}
                                    className="mdocs-demo-btn-primary h-8 w-8 rounded-xl flex items-center justify-center shrink-0 transition-colors"
                                    title={t("Parar resposta")}
                                    aria-label={t("Parar resposta")}
                                  >
                                    <span className="w-3 h-3 rounded-[2px] bg-current" />
                                  </button>
                                )
                              }
                              return (
                                <button
                                  type="submit"
                                  disabled={(!chatQuery.trim() && chatAttachments.length === 0) || chatBusy || chatMessages.some((m) => m.streaming)}
                                  className="h-8 w-8 rounded-xl bg-accent text-bg flex items-center justify-center shrink-0 hover:opacity-90 disabled:opacity-40"
                                  title={t("Enviar")}
                                  aria-label={t("Enviar")}
                                >
                                  <IconSend size={14} />
                                </button>
                              )
                            })()}
                          </div>
                        </form>
                        {(busyMessage || (chatBusy && !chatMessages.some((m) => m.streaming))) && (
                          <div className="text-[10px] text-text-muted text-center" role="status">
                            {chatBusy && !chatMessages.some((m) => m.streaming) ? t('Enviando...') : busyMessage}
                          </div>
                        )}
                      </div>
                    </div>
                  </section>
                </div>
              </div>

              {/* Painel Direito: ESTÚDIO (Estilo NotebookLM: Lista limpa em linha única + Gerados) */}
              <section
                className={`mdocs-ws-right ${mobilePanel !== 'studio' ? 'mdocs-ws-hidden-mobile' : ''}`}
              >
                <div className="px-4 py-3.5 flex items-center justify-between shrink-0">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">{t("Estúdio")}</span>
                  <button
                    type="button"
                    onClick={() => setShowAllStudioTools((v) => !v)}
                    title={showAllStudioTools ? t('Mostrar menos opções') : t('Ver todas as {count} opções', { count: TOOL_CATALOG.length })}
                    className="text-[11px] text-accent hover:underline"
                  >
                    {showAllStudioTools ? t('Menos') : t('Ver todos ({count})', { count: TOOL_CATALOG.length })}
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto px-4 pb-5 space-y-6">
                  <div className="grid grid-cols-2 gap-2.5">
                    {(showAllStudioTools ? TOOL_CATALOG : TOOL_CATALOG.filter((tItem) => tItem.featuredCompact)).map((tool) => (
                      <button
                        key={tool.id}
                        type="button"
                        title={`${tool.label}: ${tool.description}`}
                        onClick={() => {
                          setSelectedTool(tool.id)
                          setSelectedTemplate('')
                          setConfigStep('config')
                          setModal('generate_config')
                        }}
                        className="px-3 py-2.5 rounded-xl bg-card hover:bg-input text-left flex items-center gap-2 min-w-0 transition-colors"
                      >
                        <span className="text-sm mdocs-emoji shrink-0">{tool.emoji}</span>
                        <span className="text-[11px] font-medium text-text truncate">{tool.label}</span>
                      </button>
                    ))}
                  </div>

                  {/* Documentos gerados logo abaixo (com loading em segundo plano) */}
                  {(() => {
                    const projectGenItems = generatingItems.filter((g) => g.projectId === activeProject.id)
                    const totalDocs = artifacts.length + projectGenItems.length
                    return (
                      <div className="space-y-3 pt-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                            {loadingProjectData && totalDocs === 0
                              ? t('Carregando projeto...')
                              : t('Gerados ({count})', { count: totalDocs })}
                          </span>
                        </div>

                        {loadingProjectData && totalDocs === 0 ? (
                          <div className="py-8 flex flex-col items-center justify-center gap-2 text-text-muted">
                            <span className="w-4 h-4 rounded-full border-2 border-accent/25 border-t-accent animate-spin" />
                            <div className="text-xs">{t('Carregando projeto...')}</div>
                          </div>
                        ) : totalDocs === 0 ? (
                          <div className="py-8 text-center space-y-2 px-4">
                            <div className="text-text-muted flex justify-center">
                              <IconSparkles size={18} />
                            </div>
                            <div className="text-xs font-medium text-text">{t("O resultado do Estúdio será salvo aqui")}</div>
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {projectGenItems.map((item) => (
                              <div
                                key={item.id}
                                className="w-full p-2.5 rounded-xl bg-card flex items-center justify-between gap-2"
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <div className="w-7 h-7 rounded-lg bg-accent/15 flex items-center justify-center text-sm mdocs-emoji shrink-0">
                                    {item.emoji}
                                  </div>
                                  <div className="min-w-0">
                                    <div className="text-xs font-semibold text-text truncate" title={item.label}>{item.label}</div>
                                    <div className="text-[10px] text-text-muted truncate">
                                      {item.status === 'running'
                                        ? `${item.percent ?? 5}% · ${item.stageDetail || t('Na fila...')}`
                                        : t('Parado')}
                                    </div>
                                  </div>
                                </div>
                                {item.status === 'running' ? (
                                  <div className="flex items-center gap-2 shrink-0">
                                    <span
                                      className="w-4 h-4 rounded-full border-2 border-accent/25 border-t-accent animate-spin shrink-0"
                                      aria-label={t("Gerando")}
                                    />
                                    <button
                                      type="button"
                                      onClick={() => stopGeneratingItem(item.id)}
                                      title={t("Parar geração")}
                                      aria-label={t("Parar geração")}
                                      className="w-6 h-6 rounded-lg bg-accent/15 text-accent hover:bg-accent/25 flex items-center justify-center shrink-0 transition-colors"
                                    >
                                      <span className="w-2.5 h-2.5 rounded-[2px] bg-current" />
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => void resumeGeneratingItem(item)}
                                      title={t("Continuar geração")}
                                      className="px-2 py-0.5 rounded-md bg-accent/15 text-accent hover:bg-accent/25 text-[10px] font-semibold shrink-0 transition-colors"
                                    >
                                      {t("Continuar")}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => dismissGeneratingItem(item.id)}
                                      title={t("Remover da lista")}
                                      className="p-1 rounded-md text-text-muted hover:text-text hover:bg-input shrink-0"
                                    >
                                      <IconX size={12} />
                                    </button>
                                  </div>
                                )}
                              </div>
                            ))}
                            {artifacts.map((art) => {
                              const isFresh = unseenArtifactIds.includes(art.id)
                              const toolMeta = TOOL_CATALOG.find((t) => t.id === art.toolId)
                              const iconEmoji = toolMeta?.emoji || '📄'
                              return (
                                <div
                                  key={art.id}
                                  className={`group w-full text-left px-2.5 py-2 rounded-xl hover:bg-card/80 flex items-center justify-between gap-2.5 transition-colors ${isFresh ? 'mdocs-card-ready' : ''}`}
                                >
                                  <button
                                    type="button"
                                    title={art.title}
                                    onClick={() => openArtifactItem(art)}
                                    onContextMenu={(e) => openArtifactContextMenu(e, art)}
                                    className="flex-1 min-w-0 flex items-center gap-3 text-left cursor-pointer"
                                  >
                                    <span className="text-xl leading-none mdocs-emoji shrink-0" aria-hidden="true">
                                      {iconEmoji}
                                    </span>
                                    <div className="min-w-0">
                                      <div className="text-xs font-semibold text-text truncate">{art.title}</div>
                                      <div className="text-[11px] text-text-muted truncate">
                                        {formatRelativeDate(art.updatedAt || art.createdAt, locale, t)} · v{art.currentVersion || 1} · {Object.keys(art.exportFiles || {}).join(' · ').toUpperCase() || 'DOCX'}
                                      </div>
                                    </div>
                                  </button>
                                  <div className="flex items-center gap-1 shrink-0">
                                    {isFresh && <span className="w-2 h-2 rounded-full bg-success animate-pulse" aria-label={t("Novo")} />}
                                    <button
                                      type="button"
                                      onClick={(e) => openArtifactContextMenu(e, art)}
                                      title={t("Mais opções")}
                                      aria-label={t("Mais opções")}
                                      className="w-7 h-7 rounded-lg text-text-muted hover:text-text hover:bg-input flex items-center justify-center transition-colors"
                                    >
                                      <IconMoreVertical size={14} />
                                    </button>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )
                  })()}
                </div>
              </section>
            </div>
          </div>
        )}

        {/* ── TELA 05 & 06: TELA ÚNICA DE GERAÇÃO -> PRÉVIA & EXPORTAR ────────── */}
        {(view === 'generating' || (view === 'export' && activeArtifact)) && (
          <div className="mdocs-export-grid">
            {/* Coluna Esquerda: Folha inteira de cima a baixo, sem scroll e sem margens laterais cinzas */}
            <section className="bg-bg overflow-hidden p-3 flex flex-col items-center justify-center min-h-0 h-full">
              {view === 'generating' ? (
                <div className="w-full max-w-[460px] h-full rounded-xl bg-card shadow-glass-md p-7 flex flex-col justify-between">
                  <div className="space-y-5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="w-8 h-8 rounded-xl bg-input flex items-center justify-center text-base mdocs-emoji shrink-0">
                          {activeToolSpec.emoji}
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-text truncate">{activeToolSpec.label}</div>
                          <div className="text-[11px] text-text-muted">{t("Gerando prévia...")}</div>
                        </div>
                      </div>
                      <span className="px-2.5 py-1 rounded-full bg-accent/10 text-accent text-[11px] font-semibold tabular-nums shrink-0">
                        {Math.round(((genStep + 1) / GENERATING_STEPS.length) * 100)}%
                      </span>
                    </div>

                    <div className="space-y-3 animate-pulse pt-2">
                      <div className="h-4 w-2/3 rounded-md bg-input" />
                      <div className="h-3 w-1/3 rounded-md bg-input/80" />
                      <div className="pt-4 space-y-2.5">
                        <div className="h-2.5 w-full rounded bg-input" />
                        <div className="h-2.5 w-11/12 rounded bg-input" />
                        <div className="h-2.5 w-4/5 rounded bg-input" />
                        <div className="h-2.5 w-full rounded bg-input" />
                        <div className="h-2.5 w-9/12 rounded bg-input" />
                      </div>
                      <div className="pt-3 space-y-2.5">
                        <div className="h-2.5 w-full rounded bg-input" />
                        <div className="h-2.5 w-10/12 rounded bg-input" />
                        <div className="h-2.5 w-3/4 rounded bg-input" />
                        <div className="h-2.5 w-5/6 rounded bg-input" />
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2.5 animate-pulse">
                    <div className="h-12 rounded-xl bg-input/70" />
                    <div className="h-12 rounded-xl bg-input/70" />
                    <div className="h-12 rounded-xl bg-input/70" />
                  </div>
                </div>
              ) : activeArtifact ? (
                <div
                  className={`w-full h-full flex flex-col items-center gap-2 min-h-0 ${
                    Array.isArray(activeArtifact.structuredData?.cards) ? 'justify-start' : 'justify-center'
                  }`}
                >
                  {activeArtifact.toolId === 'video' && activeArtifact.exportFiles?.mp4 ? (
                    <div className="flex-1 min-h-0 w-full flex flex-col gap-3 pt-1">
                      {videoLoading ? (
                        <div className="text-xs text-text-muted pt-8 text-center">{t("Carregando prévia do vídeo...")}</div>
                      ) : videoPreviewUrl ? (
                        <>
                          <div
                            className={`relative flex items-center justify-center rounded-xl overflow-hidden shadow-glass-md bg-bg border border-border shrink-0 ${activeArtifact.structuredData?.aspectRatio === '9:16'
                              ? 'h-[68%] aspect-[9/16] mx-auto'
                              : 'w-full h-[64%] min-h-[360px]'
                              }`}
                          >
                            <video
                              ref={videoRef}
                              src={videoPreviewUrl}
                              controls
                              preload="auto"
                              playsInline
                              onPlay={() => setVideoPlaying(true)}
                              onPause={() => setVideoPlaying(false)}
                              onEnded={() => setVideoPlaying(false)}
                              className="w-full h-full rounded-xl object-contain"
                            />
                            {!videoPlaying && (
                              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                                <button
                                  type="button"
                                  onClick={() => {
                                    void videoRef.current?.play()
                                  }}
                                  aria-label={t("Reproduzir vídeo")}
                                  className="pointer-events-auto w-14 h-14 rounded-full bg-card/90 text-text border border-border shadow-glass-md flex items-center justify-center hover:scale-105 hover:border-accent transition-all backdrop-blur-md"
                                >
                                  <svg viewBox="0 0 24 24" className="w-6 h-6 fill-current ml-0.5" aria-hidden="true">
                                    <polygon points="6,4 20,12 6,20" />
                                  </svg>
                                </button>
                              </div>
                            )}
                          </div>
                          <div className="w-full flex-1 min-h-0 overflow-y-auto px-1 py-2 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <div className="text-xs font-semibold text-text truncate">
                                {activeArtifact.structuredData?.title || activeArtifact.title}
                              </div>
                              <span className="text-[11px] text-text-muted shrink-0">
                                {Array.isArray(activeArtifact.structuredData?.scenes)
                                  ? t('{count} cenas', { count: activeArtifact.structuredData.scenes.length })
                                  : activeArtifact.summary}
                              </span>
                            </div>
                            {(activeArtifact.structuredData?.description ||
                              activeArtifact.structuredData?.summary) && (
                                <p className="text-xs text-text-muted leading-relaxed">
                                  {activeArtifact.structuredData?.description ||
                                    activeArtifact.structuredData?.summary}
                                </p>
                              )}
                            {Array.isArray(activeArtifact.structuredData?.scenes) &&
                              activeArtifact.structuredData.scenes.length > 0 && (
                                <div className="space-y-1.5 pt-1">
                                  {activeArtifact.structuredData.scenes.map((sc: any, idx: number) => (
                                    <div key={sc.id || idx} className="text-xs text-text-muted leading-relaxed">
                                      <span className="font-medium text-text">
                                        {idx + 1}. {sc.heading}:
                                      </span>{' '}
                                      {sc.narration}
                                    </div>
                                  ))}
                                </div>
                              )}
                          </div>
                        </>
                      ) : (
                        <div className="text-xs text-text-muted text-center pt-8 space-y-2">
                          <div>{t("Não foi possível carregar a prévia do vídeo.")}</div>
                          <button
                            type="button"
                            onClick={() => setVideoRetryNonce((n) => n + 1)}
                            className="h-7 px-3 rounded-lg border border-border bg-card text-text text-[11px] font-medium hover:border-accent/60"
                          >
                            {t('Tentar novamente')}
                          </button>
                        </div>
                      )}
                    </div>
                  ) : activeArtifact.toolId === 'podcast' && (activeArtifact.exportFiles?.mp3 || activeArtifact.exportFiles?.wav) ? (
                    <div className="flex-1 min-h-0 w-full flex flex-col items-center justify-center gap-4 p-4 overflow-y-auto">
                      <div className="w-full max-w-lg rounded-2xl bg-card border border-border p-5 space-y-4 shadow-glass-sm">
                        <div className="flex items-start gap-3">
                          <div className="w-10 h-10 rounded-xl bg-accent/15 text-accent flex items-center justify-center shrink-0">
                            <IconMic size={18} />
                          </div>
                          <div className="min-w-0">
                            <h4 className="text-sm font-semibold text-text truncate">{activeArtifact.title}</h4>
                            {activeArtifact.summary && (
                              <p className="text-[11px] text-text-muted line-clamp-2 mt-0.5">{activeArtifact.summary}</p>
                            )}
                          </div>
                        </div>
                        {audioLoading ? (
                          <div className="text-xs text-text-muted py-3 text-center">{t('Carregando áudio do podcast...')}</div>
                        ) : audioPreviewUrl ? (
                          <audio src={audioPreviewUrl} controls preload="auto" className="w-full" />
                        ) : (
                          <div className="text-xs text-text-muted py-3 text-center space-y-2">
                            <div>{t('Não foi possível carregar o áudio do podcast.')}</div>
                            <button
                              type="button"
                              onClick={() => setAudioRetryNonce((n) => n + 1)}
                              className="h-7 px-3 rounded-lg border border-border bg-card text-text text-[11px] font-medium hover:border-accent/60"
                            >
                              {t('Tentar novamente')}
                            </button>
                          </div>
                        )}
                      </div>
                      {Array.isArray(activeArtifact.structuredData?.turns) && activeArtifact.structuredData.turns.length > 0 && (
                        <div className="w-full max-w-lg rounded-2xl bg-card/60 border border-border p-4 space-y-2 max-h-[42vh] overflow-y-auto">
                          {activeArtifact.structuredData.turns.map((turn: any, idx: number) => (
                            <div key={turn.id || idx} className="text-xs leading-relaxed text-text">
                              <span className="font-semibold text-accent">
                                {turn.speakerName || (turn.speaker === 'hostB' ? t('Voz 2') : t('Voz 1'))}:{' '}
                              </span>
                              <span className="text-text-muted">{turn.text}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : Array.isArray(activeArtifact.previewSvgs) && activeArtifact.previewSvgs.length > 0 ? (
                    <div
                      className="flex-1 min-h-0 w-full overflow-auto flex p-2 select-none"
                      onWheel={(e) => {
                        e.preventDefault()
                        const delta = e.deltaY < 0 ? 0.15 : -0.15
                        setPreviewZoom((z) => Math.min(3, Math.max(0.5, Number((z + delta).toFixed(2)))))
                      }}
                    >
                      {sanitizedPreviewSvg ? (
                        <div
                          style={{
                            height: `${Math.round(previewZoom * 100)}%`,
                            minHeight: `${Math.round(previewZoom * 100)}%`
                          }}
                          className="m-auto flex items-center justify-center shrink-0 [&>svg]:h-full [&>svg]:w-auto [&>svg]:max-w-none [&>svg]:rounded-xl [&>svg]:shadow-glass-md"
                          dangerouslySetInnerHTML={{ __html: sanitizedPreviewSvg }}
                        />
                      ) : (
                        <div className="m-auto text-xs text-text-muted text-center px-4">
                          {t('Prévia não disponível para este formato.')}
                        </div>
                      )}
                    </div>
                  ) : Array.isArray(activeArtifact.structuredData?.sheets) && activeArtifact.structuredData.sheets.length > 0 ? (
                    (() => {
                      const sheets = activeArtifact.structuredData.sheets
                      const activeSheetIdx = previewPageIdx < sheets.length ? previewPageIdx : 0
                      const sheet = sheets[activeSheetIdx] || sheets[0]
                      const headers: string[] = Array.isArray(sheet?.headers) ? sheet.headers : []
                      const rows: any[][] = Array.isArray(sheet?.rows) ? sheet.rows : []
                      const colCount = Math.max(headers.length, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)), 1)
                      const colLetter = (i: number) => String.fromCharCode(65 + (i % 26))
                      const hasHeaders = headers.length > 0
                      const sel = selectedCell || { row: 0, col: 0 }
                      const activeRef = `${colLetter(sel.col)}${sel.row + 1}`
                      const activeValue =
                        sel.row === 0 && hasHeaders
                          ? headers[sel.col] ?? ''
                          : rows[hasHeaders ? sel.row - 1 : sel.row]?.[sel.col] ?? ''
                      return (
                        <div className="w-full flex-1 min-h-0 rounded-xl bg-card border border-border shadow-glass-md overflow-hidden flex flex-col">
                          {/* Excel-like Top Title + Formula Bar */}
                          <div className="px-3 py-2 border-b border-border bg-bg flex items-center justify-between gap-2 shrink-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="px-2 py-0.5 rounded bg-accent/15 text-accent text-[10px] font-bold tracking-wide shrink-0">XLSX</span>
                              <span className="text-xs font-semibold text-text truncate">
                                {activeArtifact.structuredData.workbookTitle || activeArtifact.title}
                              </span>
                            </div>
                            <span className="text-[10px] text-text-muted shrink-0 tabular-nums">
                              {rows.length + (hasHeaders ? 1 : 0)} × {colCount}
                            </span>
                          </div>
                          <div className="px-2.5 py-1.5 border-b border-border bg-card flex items-center gap-2 text-[11px] shrink-0">
                            <span className="px-2 py-0.5 rounded border border-border bg-input font-mono text-[10px] font-semibold text-text min-w-[38px] text-center tabular-nums">
                              {activeRef}
                            </span>
                            <span className="text-accent font-serif italic text-xs select-none">fx</span>
                            <span className="flex-1 min-w-0 truncate text-text font-mono text-[11px] px-2 py-0.5 rounded bg-input/60 border border-border/60">
                              {String(activeValue)}
                            </span>
                          </div>

                          {/* Spreadsheet Grid */}
                          <div className="flex-1 min-h-0 overflow-auto bg-card">
                            <table className="w-full border-collapse text-xs">
                              <thead className="sticky top-0 z-10">
                                <tr className="bg-input text-text-muted">
                                  <th className="w-10 px-2 py-1 border-b border-r border-border text-center text-[10px] font-medium sticky left-0 bg-input z-20" />
                                  {Array.from({ length: colCount }).map((_, cIdx) => (
                                    <th
                                      key={cIdx}
                                      className={`px-3 py-1 border-b border-r border-border text-center text-[10px] font-semibold select-none ${sel.col === cIdx ? 'bg-accent/15 text-accent' : ''}`}
                                    >
                                      {colLetter(cIdx)}
                                    </th>
                                  ))}
                                </tr>
                                {hasHeaders && (
                                  <tr className="bg-accent/15 text-text font-semibold">
                                    <td className="px-2 py-2 border-b border-r border-border text-center text-[10px] text-text-muted bg-input sticky left-0">1</td>
                                    {Array.from({ length: colCount }).map((_, cIdx) => {
                                      const isSel = sel.row === 0 && sel.col === cIdx
                                      return (
                                        <td
                                          key={cIdx}
                                          tabIndex={0}
                                          aria-selected={isSel}
                                          onClick={() => setSelectedCell({ row: 0, col: cIdx })}
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter' || e.key === ' ') {
                                              e.preventDefault()
                                              setSelectedCell({ row: 0, col: cIdx })
                                            }
                                          }}
                                          className={`px-3 py-2 border-b border-r border-border whitespace-nowrap cursor-cell focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${isSel ? 'ring-2 ring-inset ring-accent bg-accent/20' : ''}`}
                                        >
                                          {headers[cIdx] ?? ''}
                                        </td>
                                      )
                                    })}
                                  </tr>
                                )}
                              </thead>
                              <tbody>
                                {rows.map((row, rIdx) => {
                                  const gridRow = hasHeaders ? rIdx + 1 : rIdx
                                  return (
                                    <tr key={rIdx} className="even:bg-input/25 hover:bg-accent/5 transition-colors">
                                      <td className={`px-2 py-1.5 border-b border-r border-border text-center text-[10px] sticky left-0 tabular-nums select-none ${sel.row === gridRow ? 'bg-accent/15 text-accent font-semibold' : 'bg-input/60 text-text-muted'}`}>
                                        {gridRow + 1}
                                      </td>
                                      {Array.from({ length: colCount }).map((_, cIdx) => {
                                        const cellVal = row?.[cIdx]
                                        const isNum = typeof cellVal === 'number' && Number.isFinite(cellVal)
                                        const isSel = sel.row === gridRow && sel.col === cIdx
                                        return (
                                          <td
                                            key={cIdx}
                                            tabIndex={0}
                                            aria-selected={isSel}
                                            onClick={() => setSelectedCell({ row: gridRow, col: cIdx })}
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter' || e.key === ' ') {
                                                e.preventDefault()
                                                setSelectedCell({ row: gridRow, col: cIdx })
                                              }
                                            }}
                                            className={`px-3 py-1.5 border-b border-r border-border text-text align-top cursor-cell focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${isNum ? 'text-right tabular-nums' : ''} ${isSel ? 'ring-2 ring-inset ring-accent bg-accent/10' : ''}`}
                                          >
                                            {cellVal !== undefined && cellVal !== null ? String(cellVal) : ''}
                                          </td>
                                        )
                                      })}
                                    </tr>
                                  )
                                })}
                                {sheet?.summaryFormulaRow && rows.length > 0 && (
                                  <tr className="bg-accent/10 font-semibold text-text">
                                    <td className="px-2 py-1.5 border-b border-r border-border text-center text-[10px] text-text-muted bg-input/60 sticky left-0 tabular-nums">
                                      {rows.length + (hasHeaders ? 2 : 1)}
                                    </td>
                                    {Array.from({ length: colCount }).map((_, cIdx) => {
                                      const allNum = rows.every((r) => typeof r?.[cIdx] === 'number')
                                      const sumVal = allNum ? rows.reduce((acc, r) => acc + Number(r[cIdx] || 0), 0) : null
                                      return (
                                        <td
                                          key={cIdx}
                                          className={`px-3 py-1.5 border-b border-r border-border ${cIdx > 0 && allNum ? 'text-right tabular-nums' : ''}`}
                                        >
                                          {cIdx === 0 ? t('Total') : sumVal !== null ? sumVal : ''}
                                        </td>
                                      )
                                    })}
                                  </tr>
                                )}
                              </tbody>
                            </table>
                          </div>

                          {/* Excel-like Bottom Sheet Tabs */}
                          <div className="px-2.5 py-1.5 border-t border-border bg-bg flex items-center gap-1 overflow-x-auto shrink-0">
                            {sheets.map((sh: any, idx: number) => (
                              <button
                                key={idx}
                                type="button"
                                onClick={() => {
                                  setPreviewPageIdx(idx)
                                  setSelectedCell(null)
                                }}
                                className={`h-7 px-3 rounded-md text-[11px] font-medium transition-colors shrink-0 border ${activeSheetIdx === idx
                                  ? 'bg-card text-accent border-border border-b-2 border-b-accent font-semibold'
                                  : 'bg-transparent text-text-muted border-transparent hover:bg-input hover:text-text'
                                  }`}
                              >
                                {sh.name || t('Aba {number}', { number: idx + 1 })}
                              </button>
                            ))}
                          </div>
                        </div>
                      )
                    })()
                  ) : Array.isArray(activeArtifact.structuredData?.cards) ? (
                    <QuizPlayer
                      artifactKey={`${activeArtifact.id}:${activeArtifact.currentVersion || 1}`}
                      title={activeArtifact.structuredData?.deckTitle || activeArtifact.title}
                      questions={activeArtifact.structuredData.cards}
                    />
                  ) : Array.isArray(activeArtifact.structuredData?.turns) ? (
                    <div className="p-5 rounded-xl bg-card shadow-glass-md space-y-3">
                      {activeArtifact.structuredData.turns.map((turn: any, idx: number) => (
                        <div key={idx} className="text-xs space-y-0.5">
                          <span className="font-semibold text-accent">{turn.speaker}: </span>
                          <span className="text-text">{turn.text}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="p-5 rounded-xl bg-card border border-border text-xs text-text-muted text-center max-w-md space-y-2">
                      <div className="font-medium text-text">{activeArtifact.title}</div>
                      <div>{t('Prévia não disponível para este formato.')}</div>
                    </div>
                  )}

                  {!(activeArtifact.toolId === 'video' && activeArtifact.exportFiles?.mp4) &&
                    !(activeArtifact.toolId === 'podcast' && (activeArtifact.exportFiles?.mp3 || activeArtifact.exportFiles?.wav)) &&
                    Array.isArray(activeArtifact.previewSvgs) &&
                    activeArtifact.previewSvgs.length > 0 && (
                    <div className="flex items-center justify-center gap-3 text-xs text-text-muted flex-wrap">
                      {activeArtifact.previewSvgs.length > 1 && (
                        <>
                          <button
                            disabled={previewPageIdx <= 0}
                            onClick={() => setPreviewPageIdx((i) => Math.max(0, i - 1))}
                            className="h-7 px-3 rounded-lg border border-border bg-card text-text disabled:opacity-40"
                          >
                            {t("Anterior")}
                          </button>
                          <span className="tabular-nums">
                            {t('Página {current} de {total}', { current: previewPageIdx + 1, total: activeArtifact.previewSvgs.length })}
                          </span>
                          <button
                            disabled={previewPageIdx >= activeArtifact.previewSvgs.length - 1}
                            onClick={() =>
                              setPreviewPageIdx((i) => Math.min(activeArtifact.previewSvgs.length - 1, i + 1))
                            }
                            className="h-7 px-3 rounded-lg border border-border bg-card text-text disabled:opacity-40"
                          >
                            {t("Próxima")}
                          </button>
                        </>
                      )}
                      <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-1.5 h-7">
                        <button
                          type="button"
                          disabled={previewZoom <= 0.5}
                          onClick={() => setPreviewZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                          title={t("Diminuir zoom")}
                          aria-label={t("Diminuir zoom")}
                          className="w-6 h-5 rounded flex items-center justify-center text-text hover:bg-input disabled:opacity-40"
                        >
                          −
                        </button>
                        <button
                          type="button"
                          onClick={() => setPreviewZoom(1)}
                          title={t("Redefinir zoom")}
                          aria-label={t("Redefinir zoom")}
                          className="px-1.5 h-5 rounded text-[11px] font-medium text-text hover:bg-input tabular-nums"
                        >
                          {Math.round(previewZoom * 100)}%
                        </button>
                        <button
                          type="button"
                          disabled={previewZoom >= 3}
                          onClick={() => setPreviewZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
                          title={t("Aumentar zoom")}
                          aria-label={t("Aumentar zoom")}
                          className="w-6 h-5 rounded flex items-center justify-center text-text hover:bg-input disabled:opacity-40"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : null}
            </section>

            {/* Coluna Direita: Progresso durante geração -> Exportar/Editar ao concluir */}
            <section className="bg-bg overflow-y-auto p-6 space-y-5">
              {view === 'generating' ? (
                <div className="space-y-4">
                  <div className="p-4 rounded-2xl bg-card space-y-3">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold uppercase tracking-wider text-text-muted text-[10px]">
                        {t('Etapa {current} de {total}', { current: genStep + 1, total: GENERATING_STEPS.length })}
                      </span>
                      <span className="font-semibold text-text tabular-nums">
                        {Math.round(((genStep + 1) / GENERATING_STEPS.length) * 100)}%
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-input overflow-hidden">
                      <div
                        className="h-full bg-accent transition-all duration-500"
                        style={{ width: `${Math.round(((genStep + 1) / GENERATING_STEPS.length) * 100)}%` }}
                      />
                    </div>
                    <div className="text-[11px] text-text-muted">{busyMessage || t('Processando...')}</div>
                  </div>

                  <div className="p-4 rounded-2xl bg-card space-y-3">
                    {GENERATING_STEPS.map((label, idx) => {
                      const done = idx < genStep
                      const current = idx === genStep
                      return (
                        <div key={label} className="flex items-center justify-between gap-3 text-xs">
                          <div className="flex items-center gap-2.5">
                            <div
                              className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 ${done
                                ? 'bg-success/15 text-success'
                                : current
                                  ? 'bg-accent/15 text-accent'
                                  : 'bg-input text-transparent'
                                }`}
                            >
                              {done ? <IconCheck size={11} /> : current ? <span className="w-1.5 h-1.5 rounded-full bg-accent animate-ping" /> : null}
                            </div>
                            <span className={current || done ? 'text-text font-medium' : 'text-text-muted'}>
                              {label}
                            </span>
                          </div>
                          <span className="text-[10px] text-text-muted">
                            {done ? t('concluído') : current ? t('em andamento') : t('aguardando')}
                          </span>
                        </div>
                      )
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      stopGenerationPoll()
                      suppressGenerationAutoOpenRef.current = true
                      const entries = activeGenerationsForProject(sessionStorage, activeProjectIdRef.current || '')
                      for (const entry of entries) {
                        cancelledGenIdsRef.current.add(entry.requestId)
                        removeActiveGeneration(sessionStorage, entry.requestId)
                        void sdk.api
                          .post(`/extensions/${EXT_ID}/generate`, { cancelRequestId: entry.requestId })
                          .catch(() => { })
                        setGeneratingItems((prev) =>
                          prev.map((item) =>
                            item.id === entry.requestId ? { ...item, status: 'stopped' } : item
                          )
                        )
                      }
                      setBusyMessage(null)
                      setView('workspace')
                    }}
                    className="w-full h-9 rounded-xl bg-card text-xs font-medium text-text hover:bg-input"
                  >
                    {t("Cancelar geração")}
                  </button>
                </div>
              ) : activeArtifact ? (
                <>
                  <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-input">
                    {[
                      { id: 'preview', label: t('Prévia') },
                      { id: 'edit', label: t('Editar') },
                      { id: 'export', label: t('Exportar') }
                    ].map((tab) => (
                      <button
                        key={tab.id}
                        onClick={() => setExportTab(tab.id as any)}
                        className={`h-7 rounded-lg text-xs font-medium transition-colors ${exportTab === tab.id ? 'bg-card text-text' : 'text-text-muted hover:text-text'
                          }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  {exportTab === 'export' && (
                    <div className="space-y-5">
                      <div className="grid grid-cols-2 gap-3">
                        {Object.keys(activeArtifact.exportFiles || { docx: true, pdf: true }).map((fmt) => (
                          <button
                            key={fmt}
                            onClick={() => void handleExport(fmt)}
                            className="p-3.5 rounded-xl bg-card border border-border hover:border-accent/60 text-left flex items-center gap-3"
                          >
                            <div className="w-8 h-8 rounded-lg bg-input border border-border flex items-center justify-center text-accent shrink-0">
                              <IconDownload size={14} />
                            </div>
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-text uppercase">{fmt}</div>
                              <div className="text-[10px] text-text-muted">{t("Baixar")}</div>
                            </div>
                          </button>
                        ))}
                      </div>

                      {Object.keys(activeArtifact.exportFiles || {})[0] && (
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => void handleExport(Object.keys(activeArtifact.exportFiles)[0])}
                            className="flex-1 h-10 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 flex items-center justify-center gap-2"
                          >
                            <IconDownload size={14} />
                            <span>{t("Baixar")} {Object.keys(activeArtifact.exportFiles)[0].toUpperCase()}</span>
                          </button>
                          {activeArtifact.exportFiles?.pdf && (
                            <button
                              type="button"
                              onClick={() => void handleOpenFile('pdf')}
                              className="h-10 px-4 rounded-xl bg-card border border-border text-text text-xs font-semibold hover:border-accent/60 flex items-center justify-center gap-1.5 shrink-0"
                            >
                              <IconFileText size={14} />
                              <span>{t("Abrir PDF")}</span>
                            </button>
                          )}
                          {activeArtifact.exportFiles?.xlsx && (
                            <button
                              type="button"
                              onClick={() => void handleOpenFile('xlsx')}
                              className="h-10 px-4 rounded-xl bg-card border border-border text-text text-xs font-semibold hover:border-accent/60 flex items-center justify-center gap-1.5 shrink-0"
                            >
                              <IconFileText size={14} />
                              <span>{t("Abrir XLSX")}</span>
                            </button>
                          )}
                          {activeArtifact.exportFiles?.png && (
                            <button
                              type="button"
                              onClick={() => void handleOpenFile('png')}
                              className="h-10 px-4 rounded-xl bg-card border border-border text-text text-xs font-semibold hover:border-accent/60 flex items-center justify-center gap-1.5 shrink-0"
                            >
                              <IconFileText size={14} />
                              <span>{t("Abrir PNG")}</span>
                            </button>
                          )}
                        </div>
                      )}

                      <div className="pt-4 border-t border-border space-y-2.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                          {t("Opções de exportação")}
                        </div>
                        {[
                          { key: 'coverAndToc', label: t('Incluir capa e sumário') },
                          { key: 'applyLetterhead', label: t('Aplicar timbre da instituição') },
                          { key: 'aiReviewedBadge', label: t('Marcar como revisado pela IA') }
                        ].map((opt) => {
                          const checked = exportOptions[opt.key as keyof typeof exportOptions]
                          return (
                            <button
                              key={opt.key}
                              onClick={() =>
                                setExportOptions((prev) => ({
                                  ...prev,
                                  [opt.key]: !prev[opt.key as keyof typeof exportOptions]
                                }))
                              }
                              className="w-full flex items-center gap-2.5 text-xs text-text py-1"
                            >
                              <span
                                className={`w-4 h-4 rounded flex items-center justify-center border ${checked ? 'bg-accent border-accent text-bg' : 'bg-input border-border text-transparent'
                                  }`}
                              >
                                <IconCheck size={10} />
                              </span>
                              <span>{opt.label}</span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {exportTab === 'edit' && (
                    <div className="space-y-4">
                      <AutocompleteTextarea
                        aria-label={t("Ex: Deixe o tom mais formal, resuma a conclusão em 3 pontos...")}
                        value={refineText}
                        onValueChange={setRefineText}
                        rows={4}
                        placeholder={t("Ex: Deixe o tom mais formal, resuma a conclusão em 3 pontos...")}
                        wrapperClassName="relative w-full"
                        overlayPaddingClassName="p-3 text-xs"
                        className="p-3 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted"
                      />
                      {(() => {
                        const sizeCfg = getToolSizeConfig(activeArtifact.toolId)
                        return (
                          <div className="space-y-1.5">
                            <label htmlFor="mdocs-refine-size" className="text-[11px] font-medium text-text-muted block">
                              {t(sizeCfg.label)}
                            </label>
                            <select
                              id="mdocs-refine-size"
                              value={refineTargetSize}
                              onChange={(e) => setRefineTargetSize(e.target.value)}
                              className="w-full h-9 pl-2.5 pr-7 rounded-xl bg-input border border-border text-xs text-text focus:outline-none"
                            >
                              {sizeCfg.options.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.value === 'auto' ? t('Automático (manter)') : t(opt.label)}
                                </option>
                              ))}
                            </select>
                            {refineTargetSize === 'custom' && (
                              <div className="flex items-center gap-2">
                                <input
                                  type="number"
                                  min={1}
                                  aria-label={t('Qtd.')}
                                  value={refineCustomTargetSize}
                                  onChange={(e) => setRefineCustomTargetSize(e.target.value)}
                                  placeholder={t('Qtd.')}
                                  className="flex-1 min-w-0 h-9 px-2.5 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted focus:outline-none"
                                />
                                <span className="text-[11px] text-text-muted shrink-0">{t(sizeCfg.unit)}</span>
                              </div>
                            )}
                          </div>
                        )
                      })()}
                      <button
                        type="button"
                        onClick={() => void handleRefine()}
                        disabled={!refineText.trim() || refineBusy}
                        className="w-full h-9 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                      >
                        {refineBusy ? t('Refinando...') : t('Aplicar revisão')}
                      </button>
                    </div>
                  )}

                  {exportTab === 'preview' && (
                    <div className="space-y-4">
                      <div className="p-3.5 rounded-xl bg-card border border-border space-y-2 text-xs">
                        <div className="flex justify-between">
                          <span className="text-text-muted">{t("Status de qualidade")}</span>
                          <span className="text-success font-medium">
                            {activeArtifact.qaReport?.repairsApplied > 0 ? t('QA Visual auto-reparado') : t('QA Visual aprovado')}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-text-muted">{t("Versão atual")}</span>
                          <span className="text-text font-medium">v{activeArtifact.currentVersion || 1}</span>
                        </div>
                      </div>
                      {Array.isArray(activeArtifact.citations) && activeArtifact.citations.length > 0 && (
                        <div className="p-3.5 rounded-xl bg-card border border-border space-y-2">
                          <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                            {t("Citações rastreáveis")}
                          </div>
                          {activeArtifact.citations.slice(0, 8).map((c: any, idx: number) => (
                            <div key={idx} className="text-xs text-text">
                              • <span className="font-medium text-accent">{c.sourceTitle}</span>{' '}
                              <span className="text-text-muted">({c.locator})</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : null}
            </section>
          </div>
        )}

      </div>
      {/* Responsive config overlay inside mdocs-root: fullscreen in windowed, centered horizontal modal when maximized */}
      {modal === 'generate_config' && (
        <ModalShell
          onClose={() => setModal('none')}
          labelledBy="mdocs-config-title"
          portalRoot={overlayTarget}
          backdropClassName="mdocs-config-backdrop absolute inset-0"
          dialogClassName="mdocs-config-dialog mdocs-demo-marketing"
        >
            <div className="flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <h3 id="mdocs-config-title" className="mdocs-demo-display text-base font-extrabold truncate flex items-center gap-2">
                  <span className="mdocs-emoji">{activeToolSpec.emoji}</span>
                  <span className="mdocs-demo-title-grad">
                    {configStep === 'sources' ? t('Fontes para {tool}', { tool: activeToolSpec.label }) : t('Configurar {tool}', { tool: activeToolSpec.label })}
                  </span>
                </h3>
                <div className="flex items-center rounded-lg bg-input p-0.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setConfigStep('sources')}
                    className={`px-2.5 h-6 rounded-md text-[11px] font-medium transition-colors ${configStep === 'sources' ? 'bg-card text-text shadow-sm' : 'text-text-muted hover:text-text'
                      }`}
                  >
                    {t('1. Fontes ({count})', { count: sources.length })}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigStep('config')}
                    className={`px-2.5 h-6 rounded-md text-[11px] font-medium transition-colors ${configStep === 'config' ? 'bg-card text-text shadow-sm' : 'text-text-muted hover:text-text'
                      }`}
                  >
                    {t("2. Configurar")}
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setModal('none')}
                className="w-8 h-8 rounded-xl bg-input text-text-muted hover:text-text flex items-center justify-center shrink-0"
                title={t("Fechar")}
                aria-label={t("Fechar")}
              >
                <IconX size={15} />
              </button>
            </div>

            {errorBanner && (
              <div role="alert" className="shrink-0 rounded-xl border border-error/25 bg-error/10 px-3 py-2 text-xs text-error flex items-start justify-between gap-3">
                <span className="min-w-0 break-words">{errorBanner}</span>
                <button
                  type="button"
                  onClick={() => setErrorBanner(null)}
                  className="shrink-0 text-error/80 hover:text-error"
                  title={t("Fechar aviso")}
                  aria-label={t("Fechar aviso")}
                >
                  <IconX size={13} />
                </button>
              </div>
            )}

            {configStep === 'sources' ? (
              <div className="flex-1 min-h-0 flex flex-col gap-4">
                <p className="text-xs text-text-muted leading-relaxed">
                  {t("Adicione arquivos, links ou textos para fundamentar seu material, ou pule esta etapa para criar direto a partir das suas instruções.")}
                </p>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-stretch flex-1 min-h-0 overflow-y-auto">
                  <div className="md:col-span-7 space-y-3">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="w-full h-28 rounded-2xl border border-dashed border-border bg-input/50 hover:bg-input hover:border-accent/60 p-4 flex flex-col items-center justify-center gap-1.5 text-center transition-colors"
                    >
                      <IconUpload size={20} className="text-accent" />
                      <span className="text-xs font-semibold text-text">{t("Enviar arquivos do computador")}</span>
                      <span className="text-[11px] text-text-muted">{t("PDF, DOCX, PPTX, XLSX, TXT ou Markdown")}</span>
                    </button>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setInlineSourceMode((m) => (m === 'url' ? 'none' : 'url'))}
                        className={`flex-1 h-9 px-3 rounded-xl border text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${inlineSourceMode === 'url'
                          ? 'border-accent bg-accent/10 text-accent'
                          : 'border-border bg-input text-text hover:border-accent/50'
                          }`}
                      >
                        <IconGlobe size={13} />
                        <span>{t("Adicionar URL / YouTube")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setInlineSourceMode((m) => (m === 'text' ? 'none' : 'text'))}
                        className={`flex-1 h-9 px-3 rounded-xl border text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${inlineSourceMode === 'text'
                          ? 'border-accent bg-accent/10 text-accent'
                          : 'border-border bg-input text-text hover:border-accent/50'
                          }`}
                      >
                        <IconFileText size={13} />
                        <span>{t("Colar texto")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setInlineSourceMode((m) => (m === 'discover' ? 'none' : 'discover'))}
                        className={`flex-1 h-9 px-3 rounded-xl border text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${inlineSourceMode === 'discover'
                          ? 'border-accent bg-accent/10 text-accent'
                          : 'border-border bg-input text-text hover:border-accent/50'
                          }`}
                      >
                        <IconSparkles size={13} />
                        <span>{t("Descobrir")}</span>
                      </button>
                    </div>

                    {inlineSourceMode === 'discover' && (
                      <form
                        className="space-y-2.5"
                        onSubmit={(e) => {
                          void handleDiscoverSources(e)
                        }}
                      >
                        <div className="flex items-center gap-2">
                          <input
                            aria-label={t("Tema para buscar artigos e referências confiáveis...")}
                            value={discoverQuery}
                            onChange={(e) => setDiscoverQuery(e.target.value)}
                            placeholder={t("Tema para buscar artigos e referências confiáveis...")}
                            className="flex-1 h-9 px-3 rounded-xl bg-input border border-border text-xs text-text focus:outline-none focus:border-accent"
                          />
                          <button
                            type="submit"
                            disabled={!discoverQuery.trim() || discoverBusy}
                            className="h-9 px-3.5 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 disabled:opacity-40 shrink-0"
                          >
                            {discoverBusy ? t('Buscando...') : t('Buscar')}
                          </button>
                        </div>
                        {suggestions.length > 0 && (
                          <div className="space-y-1.5 max-h-[280px] overflow-y-auto pr-1">
                            {suggestions.map((sug: any, idx: number) => {
                              const suggestionKey = String(sug.id || sug.url || idx)
                              const isApproving = approvingSuggestionKeys.includes(suggestionKey)
                              return (
                                <div
                                  key={sug.url || idx}
                                  className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-input/60 border border-border/60 text-xs"
                                >
                                  <div className="min-w-0">
                                    <div className="font-medium text-text truncate">{sug.title || sug.url}</div>
                                    <div className="text-[10px] text-text-muted truncate">{sug.url}</div>
                                    {sug.snippet && (
                                      <div className="text-[10px] text-text-muted line-clamp-2">{sug.snippet}</div>
                                    )}
                                  </div>
                                  <button
                                    type="button"
                                    disabled={isApproving}
                                    onClick={() => void approveSuggestion(sug)}
                                    className="h-7 px-2.5 rounded-lg bg-accent/15 text-accent text-[11px] font-semibold hover:bg-accent/25 shrink-0 disabled:opacity-50"
                                  >
                                    {isApproving ? t('Adicionando...') : t("+ Adicionar")}
                                  </button>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </form>
                    )}

                    {inlineSourceMode === 'url' && (
                      <form
                        className="flex items-center gap-2"
                        onSubmit={async (e) => {
                          e.preventDefault()
                          const val = inlineSourceUrl.trim()
                          if (!val || inlineSourceBusy) return
                          const ok = await addInlineSource('url', val)
                          if (ok) {
                            setInlineSourceUrl('')
                            setInlineSourceMode('none')
                          }
                        }}
                      >
                        <input
                          aria-label={t("https://... ou link do YouTube")}
                          value={inlineSourceUrl}
                          onChange={(e) => setInlineSourceUrl(e.target.value)}
                          placeholder={t("https://... ou link do YouTube")}
                          enterKeyHint="done"
                          className="flex-1 h-9 px-3 rounded-xl bg-input border border-border text-xs text-text focus:outline-none focus:border-accent"
                        />
                        <button
                          type="submit"
                          disabled={!inlineSourceUrl.trim() || inlineSourceBusy}
                          className="h-9 px-3.5 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 disabled:opacity-40"
                        >
                          {inlineSourceBusy ? t('Adicionando...') : t("Adicionar")}
                        </button>
                      </form>
                    )}

                    {inlineSourceMode === 'text' && (
                      <div className="space-y-2">
                        <textarea
                          aria-label={t("Cole aqui notas, trechos ou informações de referência...")}
                          value={inlineSourceText}
                          onChange={(e) => setInlineSourceText(e.target.value)}
                          rows={3}
                          placeholder={t("Cole aqui notas, trechos ou informações de referência...")}
                          className="w-full p-2.5 rounded-xl bg-input border border-border text-xs text-text focus:outline-none focus:border-accent"
                        />
                        <div className="flex justify-end">
                          <button
                            type="button"
                            disabled={!inlineSourceText.trim() || inlineSourceBusy}
                            onClick={async () => {
                              const val = inlineSourceText.trim()
                              const ok = await addInlineSource('text', val)
                              if (ok) {
                                setInlineSourceText('')
                                setInlineSourceMode('none')
                              }
                            }}
                            className="h-8 px-3.5 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 disabled:opacity-40"
                          >
                            {t("Adicionar texto")}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="md:col-span-5 rounded-2xl border border-border bg-card/50 p-3.5 space-y-2 min-h-[280px] max-h-[460px] overflow-y-auto">
                    <div className="text-[11px] font-semibold text-text-muted uppercase tracking-wider">
                      {t('Fontes adicionadas ({count})', { count: sources.length })}
                    </div>
                    {sources.length === 0 ? (
                      <div className="py-6 text-center text-xs text-text-muted">
                        {t("Nenhuma fonte adicionada ainda.")}
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {sources.map((src) => {
                          const pending = isPendingSourceStatus(src.status)
                          const failed = src.status === 'error'
                          const errorText = failed ? String(src.errorReason || t('Erro ao adicionar fonte')) : ''
                          return (
                            <div
                              key={src.id}
                              className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-input/70 text-xs"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-text">{src.title}</div>
                                {failed && (
                                  <div className="text-[10px] text-error truncate" title={errorText}>
                                    {errorText}
                                  </div>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {pending && (
                                  <span
                                    className="w-3 h-3 rounded-full border-2 border-accent border-t-transparent animate-spin"
                                    title={t('Processando...')}
                                    aria-label={t('Processando...')}
                                  />
                                )}
                                <button
                                  type="button"
                                  onClick={() => setConfirmDialog({ kind: 'source', sourceId: src.id, sourceTitle: src.title })}
                                  title={t("Remover fonte")}
                                  aria-label={t("Remover fonte")}
                                  className="text-text-muted hover:text-error shrink-0"
                                >
                                  <IconTrash size={12} />
                                </button>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 mt-auto">
                  <button
                    type="button"
                    onClick={() => setModal('none')}
                    className="h-9 px-3.5 rounded-xl bg-input text-xs font-medium text-text hover:opacity-80"
                  >
                    {t("Cancelar")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigStep('config')}
                    className="mdocs-demo-btn-primary h-9 px-4 rounded-xl text-xs font-semibold flex items-center gap-1.5"
                  >
                    <span>{sources.length === 0 ? t('Pular fontes e configurar') : t('Continuar com {count} fonte(s)', { count: sources.length })}</span>
                    <IconChevronRight size={13} />
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex-1 min-h-0 flex flex-col gap-5">
                <p className="text-xs text-text-muted leading-relaxed">{activeToolSpec.description}</p>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-start">
                  <div className="md:col-span-7 space-y-3.5">
                    <div className="space-y-1.5">
                      <label htmlFor="mdocs-gen-instructions" className="text-[11px] font-medium text-text-muted block">{t("Instruções (opcional)")}</label>
                      <AutocompleteTextarea
                        id="mdocs-gen-instructions"
                        autoFocus
                        value={instructions}
                        onValueChange={setInstructions}
                        rows={4}
                        placeholder={t("Ex: Direcionar ao diretor de obras, tom formal, incluir prazo de 15 dias...")}
                        wrapperClassName="relative w-full"
                        overlayPaddingClassName="p-2.5 text-xs"
                        className="p-2.5 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted focus:outline-none focus:border-accent"
                      />
                    </div>

                    {/* Anexos / Imagens para incluir dentro do documento */}
                    {['oficio', 'letterhead', 'report', 'apostila', 'abnt', 'pptx', 'video', 'study_plan', 'meeting_minutes', 'contract', 'proposal', 'faq'].includes(selectedTool) && (
                      <div className="space-y-1.5">
                        <label className="text-[11px] font-medium text-text-muted block">
                          {t("Anexos neste documento (imagens PNG/JPG)")}
                        </label>
                        <label className="flex items-center justify-center gap-2 h-9 px-3 rounded-xl border border-dashed border-border bg-input/50 hover:bg-input text-[11px] text-text cursor-pointer transition-colors">
                          <IconUpload size={13} className="text-text-muted" />
                          <span>{t("+ Enviar imagens para incluir no documento")}</span>
                          <input
                            type="file"
                            multiple
                            accept=".png,.jpg,.jpeg,image/png,image/jpeg"
                            className="hidden"
                            onChange={async (e) => {
                              const files = Array.from(e.target.files || [])
                              if (files.length === 0) return
                              const added: Array<{ id: string; name: string; base64: string }> = []
                              for (const f of files) {
                                const intakeError = validateFileForIntake(f, FILE_INTAKE_POLICIES.documentImage)
                                if (intakeError) {
                                  setErrorBanner(formatFileIntakeError(intakeError, t))
                                  continue
                                }
                                try {
                                  const b64 = await fileToBase64(f)
                                  added.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, name: f.name, base64: b64 })
                                } catch (err: any) {
                                  setErrorBanner(err?.message || t('Falha ao ler arquivo'))
                                }
                              }
                              if (added.length > 0) setDocAttachments((prev) => [...prev, ...added])
                              e.target.value = ''
                            }}
                          />
                        </label>
                        {docAttachments.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-1">
                            {docAttachments.map((att) => (
                              <div
                                key={att.id}
                                className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-input text-[11px] text-text max-w-[190px]"
                              >
                                <img src={att.base64} alt={att.name} className="w-4 h-4 rounded object-cover shrink-0" />
                                <span className="truncate">{att.name}</span>
                                <button
                                  type="button"
                                  onClick={() => setDocAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                                  className="text-text-muted hover:text-error shrink-0"
                                  title={t("Remover anexo")}
                                  aria-label={t("Remover anexo")}
                                >
                                  <IconX size={11} />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="md:col-span-5 space-y-3">
                    <div className="grid grid-cols-2 gap-2.5">
                      <div className="space-y-1">
                        <label htmlFor="mdocs-gen-llm" className="text-[11px] font-medium text-text-muted block">{t("Modelo de IA")}</label>
                        <select
                          id="mdocs-gen-llm"
                          value={selectedLlmModel}
                          onChange={(e) => setSelectedLlmModel(e.target.value)}
                          className="w-full h-9 pl-2.5 pr-6 rounded-xl bg-input border border-border text-xs text-text truncate focus:outline-none"
                        >
                          <option value="">{t("Automático (Padrão)")}</option>
                          {llmProviders.map((p) => (
                            <optgroup key={p.id} label={p.name || p.id}>
                              {p.models.map((m) => (
                                <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                                  {m.label}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                      </div>

                      {(() => {
                        const sizeCfg = getToolSizeConfig(selectedTool)
                        return (
                          <div className="space-y-1">
                            <label htmlFor="mdocs-gen-size" className="text-[11px] font-medium text-text-muted block">{t(sizeCfg.label)}</label>
                            <select
                              id="mdocs-gen-size"
                              value={targetSize}
                              onChange={(e) => setTargetSize(e.target.value)}
                              className="w-full h-9 pl-2.5 pr-7 rounded-xl bg-input border border-border text-xs text-text focus:outline-none"
                            >
                              {sizeCfg.options.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {t(opt.label)}
                                </option>
                              ))}
                            </select>
                            {targetSize === 'custom' && (
                              <div className="flex items-center gap-2 pt-1">
                                <input
                                  type="number"
                                  min={1}
                                  aria-label={t('Qtd.')}
                                  value={customTargetSize}
                                  onChange={(e) => setCustomTargetSize(e.target.value)}
                                  placeholder={t('Qtd.')}
                                  className="flex-1 min-w-0 h-8 px-2.5 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted focus:outline-none"
                                />
                                <span className="text-[11px] text-text-muted shrink-0">{t(sizeCfg.unit)}</span>
                              </div>
                            )}
                          </div>
                        )
                      })()}
                    </div>

                    {(selectedTool === 'video' || selectedTool === 'podcast') && (
                      <div className="space-y-2.5">
                        <div className={speakerCount === 2 ? 'grid grid-cols-2 gap-2.5' : 'grid grid-cols-3 gap-2.5'}>
                          <div className="space-y-1">
                            <label htmlFor="mdocs-gen-speakers" className="text-[11px] font-medium text-text-muted block">{t("Interlocutores")}</label>
                            <select
                              id="mdocs-gen-speakers"
                              value={String(speakerCount)}
                              onChange={(e) => setSpeakerCount(e.target.value === '2' ? 2 : 1)}
                              title={t("Quantidade de interlocutores")}
                              className="w-full h-9 pl-2.5 pr-7 rounded-xl bg-input border border-border text-xs text-text focus:outline-none"
                            >
                              <option value="1">{t("1 (Solo)")}</option>
                              <option value="2">{t("2 (Diálogo)")}</option>
                            </select>
                          </div>

                          {speakerCount === 1 && (
                            <div className="space-y-1">
                              <label htmlFor="mdocs-gen-voice-a" className="text-[11px] font-medium text-text-muted block">{t("Voz")}</label>
                              <select
                                id="mdocs-gen-voice-a"
                                value={voiceA}
                                onChange={(e) => setVoiceA(e.target.value)}
                                title={t("Voz da narração")}
                                className="w-full h-9 pl-2.5 pr-7 rounded-xl bg-input border border-border text-xs text-text focus:outline-none"
                              >
                                <option value="">{t("Automática (Padrão)")}</option>
                                {voices.map((v) => (
                                  <option key={v.id} value={v.id}>{v.name}</option>
                                ))}
                              </select>
                            </div>
                          )}

                          <div className="space-y-1">
                            <label htmlFor="mdocs-gen-subtitles" className="text-[11px] font-medium text-text-muted block">{t("Legendas")}</label>
                            <select
                              id="mdocs-gen-subtitles"
                              value={includeSubtitles ? 'on' : 'off'}
                              onChange={(e) => setIncludeSubtitles(e.target.value === 'on')}
                              title={t("Opções de legendas")}
                              className="w-full h-9 pl-2.5 pr-7 rounded-xl bg-input border border-border text-xs text-text focus:outline-none"
                            >
                              <option value="off">{t("Sem legendas")}</option>
                              <option value="on">{t("Incluir legendas (.srt)")}</option>
                            </select>
                          </div>
                        </div>

                        {speakerCount === 2 && (
                          <div className="grid grid-cols-2 gap-2.5">
                            <div className="space-y-1">
                              <label htmlFor="mdocs-gen-voice-1" className="text-[11px] font-medium text-text-muted block">{t("Voz 1")}</label>
                              <select
                                id="mdocs-gen-voice-1"
                                value={voiceA}
                                onChange={(e) => setVoiceA(e.target.value)}
                                title={t("Voz 1")}
                                className="w-full h-9 pl-2.5 pr-7 rounded-xl bg-input border border-border text-xs text-text focus:outline-none"
                              >
                                <option value="">{t("Automática (Feminina)")}</option>
                                {voices.map((v) => (
                                  <option key={v.id} value={v.id}>{v.name}</option>
                                ))}
                              </select>
                            </div>
                            <div className="space-y-1">
                              <label htmlFor="mdocs-gen-voice-2" className="text-[11px] font-medium text-text-muted block">{t("Voz 2")}</label>
                              <select
                                id="mdocs-gen-voice-2"
                                value={voiceB}
                                onChange={(e) => setVoiceB(e.target.value)}
                                title={t("Voz 2")}
                                className="w-full h-9 pl-2.5 pr-7 rounded-xl bg-input border border-border text-xs text-text focus:outline-none"
                              >
                                <option value="">{t("Automática (Masculina)")}</option>
                                {voices.map((v) => (
                                  <option key={v.id} value={v.id}>{v.name}</option>
                                ))}
                              </select>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {selectedTool === 'letterhead' && (
                      <div className="space-y-1.5">
                        <label className="text-[11px] font-medium text-text-muted block">{t("Timbre base")}</label>
                        <button
                          type="button"
                          onClick={() => setBrandModalMode('select_style')}
                          className="w-full h-9 px-3 rounded-xl bg-input border border-dashed border-border hover:border-accent/60 text-xs text-text flex items-center justify-between gap-2 transition-colors"
                        >
                          <span className="truncate">
                            {letterheadFile
                              ? t('Baseado em: {name}', { name: letterheadFile.name })
                              : t('Enviar documento Word ou PDF')}
                          </span>
                          <IconUpload size={13} className="text-accent shrink-0" />
                        </button>
                      </div>
                    )}

                    {/* Brasão / Logo, Cabeçalho e Rodapé rápidos */}
                    {['oficio', 'letterhead', 'report', 'apostila', 'abnt', 'pptx', 'study_plan', 'meeting_minutes', 'contract', 'proposal', 'resume', 'faq'].includes(selectedTool) && (
                      <div className="space-y-2">
                        <div className="rounded-xl bg-input/65 overflow-hidden">
                          <button
                            type="button"
                            onClick={() => setLogoDropdownOpen((o) => !o)}
                            className="w-full h-9 px-3 flex items-center justify-between text-xs font-medium text-text hover:bg-input transition-colors"
                          >
                            <span className="flex items-center gap-2 truncate">
                              <span>{t("Brasão / Logo")}</span>
                              {(brandHeaderLogo || brandFooterLogo) && (
                                <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
                              )}
                            </span>
                            <span className="text-[10px] text-text-muted shrink-0">
                              {logoDropdownOpen ? '▲' : '▼'}
                            </span>
                          </button>
                          {logoDropdownOpen && (
                            <div className="px-3 pb-3 pt-1 space-y-2">
                              <div className="flex items-center gap-1.5">
                                <input
                                  aria-label={t("Buscar brasão ou logo (ex.: Brasão de Curitiba)")}
                                  value={logoSearchQuery}
                                  onChange={(e) => setLogoSearchQuery(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' && logoSearchQuery.trim() && !logoSearching) {
                                      e.preventDefault()
                                      void (async () => {
                                        setLogoSearching(true)
                                        try {
                                          const r = await sdk.api.post(`/extensions/${EXT_ID}/sources/discover`, {
                                            action: 'search_media',
                                            query: logoSearchQuery.trim(),
                                            limit: 6
                                          })
                                          setLogoSearchResults(Array.isArray(r?.data?.images) ? r.data.images : [])
                                        } finally {
                                          setLogoSearching(false)
                                        }
                                      })()
                                    }
                                  }}
                                  placeholder={t("Buscar brasão ou logo (ex.: Brasão de Curitiba)")}
                                  className="flex-1 h-8 px-2.5 rounded-lg bg-card/70 text-[11px] text-text focus:outline-none"
                                />
                                <button
                                  type="button"
                                  disabled={!logoSearchQuery.trim() || logoSearching}
                                  onClick={async () => {
                                    if (!logoSearchQuery.trim()) return
                                    setLogoSearching(true)
                                    try {
                                      const r = await sdk.api.post(`/extensions/${EXT_ID}/sources/discover`, {
                                        action: 'search_media',
                                        query: logoSearchQuery.trim(),
                                        limit: 6
                                      })
                                      setLogoSearchResults(Array.isArray(r?.data?.images) ? r.data.images : [])
                                    } finally {
                                      setLogoSearching(false)
                                    }
                                  }}
                                  className="h-8 px-2.5 rounded-lg bg-accent text-bg text-[11px] font-semibold hover:opacity-90 disabled:opacity-40 shrink-0"
                                >
                                  {logoSearching ? t("Buscando...") : t("Buscar")}
                                </button>
                              </div>

                              <div className="flex items-center justify-between gap-2 text-[11px] text-text-muted">
                                <span>{t("Aplicar em:")}</span>
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => setLogoTarget('header')}
                                    className={`px-2 py-0.5 rounded-md font-medium ${logoTarget === 'header' ? 'bg-accent text-bg' : 'bg-card/70 text-text'}`}
                                  >
                                    {t("Cabeçalho")}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setLogoTarget('footer')}
                                    className={`px-2 py-0.5 rounded-md font-medium ${logoTarget === 'footer' ? 'bg-accent text-bg' : 'bg-card/70 text-text'}`}
                                  >
                                    {t("Rodapé")}
                                  </button>
                                </div>
                              </div>

                              {logoSearchResults.length > 0 && (
                                <div className="grid grid-cols-3 gap-1.5 max-h-[140px] overflow-y-auto pr-0.5">
                                  {logoSearchResults.map((img, i) => (
                                    <button
                                      key={`${img.title}-${i}`}
                                      type="button"
                                      onClick={() => {
                                        const picked = { name: img.title, base64: img.dataUrl }
                                        if (logoTarget === 'header') setBrandHeaderLogo(picked)
                                        else setBrandFooterLogo(picked)
                                      }}
                                      title={img.title}
                                      className="flex flex-col items-center gap-1 p-1.5 rounded-lg bg-card/70 hover:bg-card border border-transparent hover:border-accent/50 transition-colors"
                                    >
                                      <img src={img.dataUrl} alt={img.title} className="w-10 h-10 object-contain rounded" />
                                      <span className="text-[10px] text-text truncate w-full text-center">{img.title}</span>
                                    </button>
                                  ))}
                                </div>
                              )}

                              {(brandHeaderLogo || brandFooterLogo) && (
                                <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg bg-card/60 text-[11px]">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <img
                                      src={(logoTarget === 'header' ? brandHeaderLogo : brandFooterLogo)?.base64 || brandHeaderLogo?.base64 || brandFooterLogo?.base64}
                                      alt=""
                                      className="w-5 h-5 object-contain rounded shrink-0"
                                    />
                                    <span className="truncate text-text">
                                      {(logoTarget === 'header' ? brandHeaderLogo?.name : brandFooterLogo?.name) || brandHeaderLogo?.name || brandFooterLogo?.name}
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (logoTarget === 'header') setBrandHeaderLogo(null)
                                      else setBrandFooterLogo(null)
                                    }}
                                    className="text-[10px] text-error shrink-0"
                                  >
                                    {t("Remover")}
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="rounded-xl bg-input/65 overflow-hidden">
                          <button
                            type="button"
                            onClick={() => setHeaderDropdownOpen((o) => !o)}
                            className="w-full h-9 px-3 flex items-center justify-between text-xs font-medium text-text hover:bg-input transition-colors"
                          >
                            <span className="flex items-center gap-2 truncate">
                              <span>{t("Cabeçalho")}</span>
                              {(brandHeaderLogo || brandHeaderText.trim()) && (
                                <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
                              )}
                            </span>
                            <span className="text-[10px] text-text-muted shrink-0">
                              {headerDropdownOpen ? '▲' : '▼'}
                            </span>
                          </button>
                          {headerDropdownOpen && (
                            <div className="px-3 pb-3 pt-1 space-y-2">
                              <div className="flex items-center justify-between gap-2">
                                <label className="flex-1 flex items-center gap-2 px-2.5 h-8 rounded-lg bg-card/70 text-[11px] text-text cursor-pointer min-w-0">
                                  {brandHeaderLogo ? <img src={brandHeaderLogo.base64} alt="" className="w-4 h-4 rounded object-cover shrink-0" /> : null}
                                  <span className="truncate">{brandHeaderLogo ? brandHeaderLogo.name : t('+ Enviar imagem')}</span>
                                  <input
                                    type="file"
                                    accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                                    className="hidden"
                                    onChange={(e) => void addBrandImageFromFile(e.target.files?.[0], 'header')}
                                  />
                                </label>
                                {sdk.has?.('clipboard.read') && !brandHeaderLogo && (
                                  <button type="button" onClick={() => void pasteBrandImageFromClipboard('header')} className="h-8 px-2 rounded-lg bg-card/70 text-[10px] text-text-muted">{t("Colar")}</button>
                                )}
                                {brandHeaderLogo && (
                                  <button type="button" onClick={() => setBrandHeaderLogo(null)} className="text-[10px] text-error">{t("Remover")}</button>
                                )}
                              </div>
                              <input
                                aria-label={t("Texto do cabeçalho (opcional)")}
                                value={brandHeaderText}
                                onChange={(e) => setBrandHeaderText(e.target.value)}
                                placeholder={t("Texto do cabeçalho (opcional)")}
                                className="w-full h-8 px-2.5 rounded-lg bg-card/70 text-[11px] text-text"
                              />
                            </div>
                          )}
                        </div>

                        <div className="rounded-xl bg-input/65 overflow-hidden">
                          <button
                            type="button"
                            onClick={() => setFooterDropdownOpen((o) => !o)}
                            className="w-full h-9 px-3 flex items-center justify-between text-xs font-medium text-text hover:bg-input transition-colors"
                          >
                            <span className="flex items-center gap-2 truncate">
                              <span>{t("Rodapé")}</span>
                              {(brandFooterLogo || brandFooterText.trim()) && (
                                <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
                              )}
                            </span>
                            <span className="text-[10px] text-text-muted shrink-0">
                              {footerDropdownOpen ? '▲' : '▼'}
                            </span>
                          </button>
                          {footerDropdownOpen && (
                            <div className="px-3 pb-3 pt-1 space-y-2">
                              <div className="flex items-center justify-between gap-2">
                                <label className="flex-1 flex items-center gap-2 px-2.5 h-8 rounded-lg bg-card/70 text-[11px] text-text cursor-pointer min-w-0">
                                  {brandFooterLogo ? <img src={brandFooterLogo.base64} alt="" className="w-4 h-4 rounded object-cover shrink-0" /> : null}
                                  <span className="truncate">{brandFooterLogo ? brandFooterLogo.name : t('+ Enviar imagem')}</span>
                                  <input
                                    type="file"
                                    accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                                    className="hidden"
                                    onChange={(e) => void addBrandImageFromFile(e.target.files?.[0], 'footer')}
                                  />
                                </label>
                                {sdk.has?.('clipboard.read') && !brandFooterLogo && (
                                  <button type="button" onClick={() => void pasteBrandImageFromClipboard('footer')} className="h-8 px-2 rounded-lg bg-card/70 text-[10px] text-text-muted">{t("Colar")}</button>
                                )}
                                {brandFooterLogo && (
                                  <button type="button" onClick={() => setBrandFooterLogo(null)} className="text-[10px] text-error">{t("Remover")}</button>
                                )}
                              </div>
                              <input
                                aria-label={t("Texto do rodapé (opcional)")}
                                value={brandFooterText}
                                onChange={(e) => setBrandFooterText(e.target.value)}
                                placeholder={t("Texto do rodapé (opcional)")}
                                className="w-full h-8 px-2.5 rounded-lg bg-card/70 text-[11px] text-text"
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <StyleCarouselSelector
                  toolId={selectedTool}
                  templates={toolTemplates}
                  value={selectedTemplate}
                  onChange={setSelectedTemplate}
                  brandKit={brandKit}
                  letterheadFileName={letterheadFile?.name || null}
                  onEditBrandKit={() => setBrandModalMode('select_style')}
                />

                <div className="flex items-center justify-between gap-2 pt-2 mt-auto">
                  <button
                    type="button"
                    onClick={() => setConfigStep('sources')}
                    className="h-9 px-3.5 rounded-xl bg-input text-xs font-medium text-text hover:opacity-80 flex items-center gap-1.5"
                  >
                    <IconChevronLeft size={13} />
                    <span>{t('Fontes ({count})', { count: sources.length })}</span>
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setModal('none')}
                      className="h-9 px-3.5 rounded-xl bg-input text-xs font-medium text-text hover:opacity-80"
                    >
                      {t("Cancelar")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setModal('none')
                        void handleGenerate()
                      }}
                      className="mdocs-demo-btn-primary h-9 px-4 rounded-xl text-xs font-semibold flex items-center gap-1.5"
                    >
                      <IconSparkles size={13} />
                      <span>{t("Gerar agora")}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
        </ModalShell>
      )}
      {/* Other overlays portaled to sdk.ui.overlayRoot() */}
      {modal !== 'none' && modal !== 'generate_config' && (
        <ModalShell
          onClose={() => setModal('none')}
          labelledBy="mdocs-generic-modal-title"
          portalRoot={overlayTarget}
        >
              <div className="flex items-center justify-between">
                <h3 id="mdocs-generic-modal-title" className="text-sm font-semibold text-text">
                  {modal === 'new_project' && t('Novo projeto')}
                  {modal === 'rename_project' && t('Editar título do projeto')}
                  {modal === 'discover' && t('Descobrir fontes confiáveis')}
                  {modal === 'add_link' && (addLinkKind === 'text' ? t('Colar texto como fonte') : t('Adicionar URL ou YouTube'))}
                  {modal === 'queue' && t('Fila de tarefas')}
                </h3>
                <button
                  type="button"
                  onClick={() => setModal('none')}
                  className="text-text-muted hover:text-text"
                  title={t('Fechar')}
                  aria-label={t('Fechar')}
                >
                  <IconX size={15} />
                </button>
              </div>

              {modal === 'rename_project' && renameProjectTarget && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault()
                    const next = renameProjectTarget.name.trim()
                    if (!next) return
                    const targetId = renameProjectTarget.id
                    const ok = await saveProjectTitle(targetId, next)
                    if (ok) {
                      setModal('none')
                      setRenameProjectTarget(null)
                    }
                  }}
                  className="space-y-3"
                >
                  <input
                    autoFocus
                    aria-label={t("Novo título do projeto")}
                    value={renameProjectTarget.name}
                    onChange={(e) => setRenameProjectTarget((prev) => (prev ? { ...prev, name: e.target.value } : null))}
                    placeholder={t("Novo título do projeto")}
                    className="w-full h-9 px-3 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted"
                    required
                  />
                  <button
                    type="submit"
                    className="w-full h-9 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90"
                  >
                    {t("Salvar título")}
                  </button>
                </form>
              )}

              {modal === 'new_project' && (
                <form onSubmit={handleCreateProject} className="space-y-3">
                  <input
                    autoFocus
                    aria-label={t("Nome do projeto (ex: Ofício prefeitura)")}
                    value={newProjName}
                    onChange={(e) => setNewProjName(e.target.value)}
                    placeholder={t("Nome do projeto (ex: Ofício prefeitura)")}
                    className="w-full h-9 px-3 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted"
                    required
                  />
                  <select
                    aria-label={t("Perfil do projeto")}
                    value={newProjProfile}
                    onChange={(e) => setNewProjProfile(e.target.value)}
                    className="w-full h-9 px-3 rounded-xl bg-input border border-border text-xs text-text"
                  >
                    <option value="general">{t("Perfil Geral")}</option>
                    <option value="student">{t("Estudante (ABNT, Quiz)")}</option>
                    <option value="teacher">{t("Professor (Apostilas, Planos de Aula)")}</option>
                    <option value="lawyer">{t("Advogado (Ofícios, Timbrados)")}</option>
                    <option value="public_servant">{t("Servidor Público (Redação Oficial)")}</option>
                    <option value="executive">{t("Executivo (PPTX, Relatórios, Podcast)")}</option>
                  </select>
                  <button
                    type="submit"
                    className="w-full h-9 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90"
                  >
                    {t("Criar projeto")}
                  </button>
                </form>
              )}

              {modal === 'add_link' && (
                <form onSubmit={handleAddLinkSubmit} className="space-y-3">
                  {addLinkKind === 'text' ? (
                    <AutocompleteTextarea
                      autoFocus
                      aria-label={t("Colar texto como fonte")}
                      value={addLinkValue}
                      onValueChange={setAddLinkValue}
                      rows={5}
                      placeholder={t("Cole aqui o texto de referência...")}
                      wrapperClassName="relative w-full"
                      overlayPaddingClassName="p-3 text-xs"
                      className="p-3 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted"
                      required
                    />
                  ) : (
                    <input
                      autoFocus
                      aria-label={t("Adicionar URL ou YouTube")}
                      value={addLinkValue}
                      onChange={(e) => setAddLinkValue(e.target.value)}
                      placeholder={t("https://...")}
                      className="w-full h-9 px-3 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted"
                      required
                    />
                  )}
                  <button
                    type="submit"
                    disabled={addLinkBusy}
                    className="w-full h-9 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                  >
                    {t("Adicionar fonte")}
                  </button>
                </form>
              )}

              {modal === 'discover' && (
                <form
                  onSubmit={async (e) => {
                    const ok = await handleDiscoverSources(e)
                    if (ok) setModal('none')
                  }}
                  className="space-y-3"
                >
                  <input
                    autoFocus
                    aria-label={t("Tema para buscar artigos e referências...")}
                    value={discoverQuery}
                    onChange={(e) => setDiscoverQuery(e.target.value)}
                    placeholder={t("Tema para buscar artigos e referências...")}
                    className="w-full h-9 px-3 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted"
                    required
                  />
                  <button
                    type="submit"
                    disabled={discoverBusy}
                    className="w-full h-9 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                  >
                    {t("Buscar sugestões")}
                  </button>
                </form>
              )}

              {modal === 'queue' && (
                <div className="space-y-2 text-xs">
                  {jobs.length === 0 ? (
                    <p className="text-text-muted">{t("Nenhuma tarefa em segundo plano registrada.")}</p>
                  ) : (
                    jobs.map((j) => (
                      <div
                        key={j.jobId}
                        className="p-3 rounded-xl bg-input border border-border flex justify-between items-center gap-2"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-text truncate">{j.label || j.tool}</div>
                          <div className="text-[11px] text-text-muted">
                            {j.status} · {j.stage || ''}
                          </div>
                        </div>
                        {(j.status === 'queued' || j.status === 'running') && (
                          <button
                            type="button"
                            onClick={() => void sdk.jobs?.cancel?.(j.jobId)}
                            className="px-2.5 py-1 rounded-lg border border-border text-error text-[11px] shrink-0"
                          >
                            {t("Cancelar")}
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
        </ModalShell>
      )}

      {artifactContextMenu && (
        <ContextMenu
          x={artifactContextMenu.x}
          y={artifactContextMenu.y}
          onClose={() => setArtifactContextMenu(null)}
          disableAutoAugment
          items={[
            {
              id: 'open',
              label: t('Abrir'),
              onClick: () => openArtifactItem(artifactContextMenu.artifact)
            },
            {
              id: 'download',
              label: t('Baixar'),
              onClick: () => void handleDownloadArtifact(artifactContextMenu.artifact)
            },
            {
              id: 'share',
              label: t('Compartilhar'),
              onClick: () => void handleShareArtifact(artifactContextMenu.artifact)
            },
            {
              id: 'rename',
              label: t('Renomear'),
              onClick: () => {
                setRenameArtifactTarget({
                  id: artifactContextMenu.artifact.id,
                  title: artifactContextMenu.artifact.title || ''
                })
              }
            },
            { divider: true },
            {
              id: 'delete',
              label: t('Excluir'),
              danger: true,
              onClick: () => {
                setConfirmDialog({
                  kind: 'artifact',
                  artifact: {
                    id: artifactContextMenu.artifact.id,
                    title: artifactContextMenu.artifact.title
                  }
                })
                setArtifactContextMenu(null)
              }
            }
          ]}
        />
      )}

      {renameArtifactTarget && (
        <ModalShell
          onClose={() => {
            if (!renameArtifactBusy) setRenameArtifactTarget(null)
          }}
          labelledBy="mdocs-rename-artifact-title"
          portalRoot={overlayTarget}
          dialogClassName="w-full max-w-sm rounded-2xl bg-card border border-border p-5 space-y-4 shadow-glass-md max-h-[85vh] overflow-y-auto"
        >
            <div className="flex items-center justify-between">
              <h3 id="mdocs-rename-artifact-title" className="text-sm font-semibold text-text">{t("Renomear arquivo")}</h3>
              <button
                type="button"
                onClick={() => setRenameArtifactTarget(null)}
                disabled={renameArtifactBusy}
                className="text-text-muted hover:text-text disabled:opacity-40"
                title={t('Fechar')}
                aria-label={t('Fechar')}
              >
                <IconX size={15} />
              </button>
            </div>
            <input
              autoFocus
              aria-label={t("Novo título...")}
              value={renameArtifactTarget.title}
              disabled={renameArtifactBusy}
              onChange={(e) =>
                setRenameArtifactTarget((prev) => (prev ? { ...prev, title: e.target.value } : null))
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleConfirmRenameArtifact()
              }}
              className="w-full h-9 px-3 rounded-xl bg-input border border-border text-xs text-text focus:outline-none focus:border-accent"
              placeholder={t("Novo título...")}
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={renameArtifactBusy}
                onClick={() => setRenameArtifactTarget(null)}
                className="h-8 px-3 rounded-xl bg-input text-xs font-medium text-text hover:opacity-80 disabled:opacity-50"
              >
                {t("Cancelar")}
              </button>
              <button
                type="button"
                disabled={renameArtifactBusy}
                onClick={() => void handleConfirmRenameArtifact()}
                className="h-8 px-3.5 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90 disabled:opacity-50"
              >
                {t("Salvar")}
              </button>
            </div>
        </ModalShell>
      )}

      {projectContextMenu && (
        <ContextMenu
          x={projectContextMenu.x}
          y={projectContextMenu.y}
          onClose={() => setProjectContextMenu(null)}
          disableAutoAugment
          items={[
            {
              id: 'rename',
              label: t('Editar título'),
              onClick: () => {
                setRenameProjectTarget({
                  id: projectContextMenu.project.id,
                  name: projectContextMenu.project.name || ''
                })
                setModal('rename_project')
              }
            },
            {
              id: 'pin',
              label: projectContextMenu.project.pinned ? t('Desafixar do topo') : t('Fixar no topo'),
              onClick: () => {
                void handleTogglePinProject(projectContextMenu.project)
              }
            },
            { divider: true },
            {
              id: 'delete',
              label: t('Excluir'),
              danger: true,
              onClick: () => {
                setConfirmDialog({
                  kind: 'project',
                  projectId: projectContextMenu.project.id,
                  projectName: projectContextMenu.project.name
                })
                setProjectContextMenu(null)
              }
            }
          ]}
        />
      )}
      {brandModalMode !== 'closed' && (
        <BrandKitModal
          open
          letterheadFile={letterheadFile}
          analysis={letterheadAnalysis}
          extracting={brandExtracting}
          selectOnSave={brandModalMode === 'select_style'}
          onClose={() => setBrandModalMode('closed')}
          onUploadFile={handleExtractBrandFromFile}
          onClearLetterheadFile={() => {
            setLetterheadFile(null)
            setLetterheadAnalysis(null)
          }}
          onConfirm={handleConfirmBrandDocument}
        />
      )}

      {confirmDialog && (
        <ModalShell
          onClose={() => {
            if (!confirmBusy) setConfirmDialog(null)
          }}
          labelledBy="mdocs-confirm-title"
          portalRoot={overlayTarget}
        >
          <h3 id="mdocs-confirm-title" className="text-sm font-semibold text-text">
            {confirmDialog.kind === 'project' && t('Excluir projeto')}
            {confirmDialog.kind === 'bulk_projects' && t('Excluir ({count})', { count: confirmDialog.projectIds?.length || 0 })}
            {confirmDialog.kind === 'artifact' && t('Excluir arquivo')}
            {confirmDialog.kind === 'source' && t('Remover fonte')}
          </h3>
          <p className="text-xs text-text-muted break-words">
            {confirmDialog.kind === 'project' && confirmDialog.projectName
              ? confirmDialog.projectName
              : confirmDialog.kind === 'artifact'
                ? confirmDialog.artifact?.title || ''
                : confirmDialog.kind === 'source'
                  ? confirmDialog.sourceTitle || ''
                  : ''}
          </p>
          <p className="text-xs text-text-muted">{t('Esta ação não pode ser desfeita.')}</p>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={confirmBusy}
              onClick={() => setConfirmDialog(null)}
              className="h-9 px-3.5 rounded-xl bg-input text-xs font-medium text-text hover:opacity-80 disabled:opacity-50"
            >
              {t('Cancelar')}
            </button>
            <button
              type="button"
              disabled={confirmBusy}
              onClick={async () => {
                if (!confirmDialog || confirmBusy) return
                setConfirmBusy(true)
                try {
                  let ok = false
                  if (confirmDialog.kind === 'project' && confirmDialog.projectId) {
                    ok = await performDeleteProject(confirmDialog.projectId)
                  } else if (confirmDialog.kind === 'bulk_projects') {
                    ok = await performBulkDeleteProjects(confirmDialog.projectIds || [])
                  } else if (confirmDialog.kind === 'artifact' && confirmDialog.artifact) {
                    ok = await handleDeleteArtifact(confirmDialog.artifact)
                  } else if (confirmDialog.kind === 'source' && confirmDialog.sourceId) {
                    ok = await performRemoveSource(confirmDialog.sourceId)
                  }
                  if (ok) setConfirmDialog(null)
                } finally {
                  setConfirmBusy(false)
                }
              }}
              className="h-9 px-4 rounded-xl bg-error text-white text-xs font-semibold hover:opacity-90 disabled:opacity-50"
            >
              {confirmBusy ? t('Excluindo...') : t('Excluir')}
            </button>
          </div>
        </ModalShell>
      )}
      </ErrorBoundary>
    </div>
  )
}
