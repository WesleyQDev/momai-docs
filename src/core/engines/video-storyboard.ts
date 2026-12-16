export interface StoryboardChunkInput {
  text?: string
}

export interface StoryboardScene {
  id: string
  component: string
  heading: string
  narration: string
  items?: string[]
  [key: string]: any
}

/**
 * Resolves the output orientation. Video defaults to horizontal 16:9 unless
 * the user explicitly asked for vertical/shorts/reels or selected the vertical
 * template.
 */
export function resolveVideoAspectRatio(opts: {
  templateId?: string | null
  templateOrientation?: string | null
  text?: string | null
}): '16:9' | '9:16' {
  const text = cleanText(opts.text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
  const verticalPattern =
    /\b(?:vertical|9\s*[:x]\s*16|shorts?|reels?|tiktok|stories|story|celular|portrait|retrato)\b/
  const explicitHorizontalPattern = /\b(?:horizontal|16\s*[:x]\s*9|widescreen|paisagem|landscape)\b/
  if (verticalPattern.test(text) && !explicitHorizontalPattern.test(text)) return '9:16'
  if (explicitHorizontalPattern.test(text)) return '16:9'
  if (opts.templateId === 'video-vertical' || opts.templateOrientation === 'portrait') return '9:16'
  return '16:9'
}

export interface EnsureVideoStoryboardOptions {
  structuredData: Record<string, any>
  title?: string
  chunks?: StoryboardChunkInput[]
  fallbackText?: string
  minScenes?: number
  maxScenes?: number
}

const FALLBACK_COMPONENTS = [
  'AnimatedBulletListScene',
  'ConceptMapScene',
  'ProcessFlowScene',
  'TimelineScene',
  'ComparisonSplitScene'
]

export const SUPPORTED_VIDEO_COMPONENTS = [
  'TitleHeroScene',
  'AnimatedBulletListScene',
  'ComparisonSplitScene',
  'MetricCounterGridScene',
  'BarChartScene',
  'ProcessFlowScene',
  'TimelineScene',
  'ConceptMapScene',
  'QuoteCalloutScene',
  'SourceImageSpotlightScene',
  'TableHighlightScene',
  'SummaryTakeawaysScene'
] as const

const SUPPORTED_COMPONENT_SET = new Set<string>(SUPPORTED_VIDEO_COMPONENTS)
const COMPONENT_ALIASES: Record<string, string> = {
  CardGridScene: 'AnimatedBulletListScene',
  StepsScene: 'ProcessFlowScene',
  WorkedExampleScene: 'AnimatedBulletListScene',
  BulletListScene: 'AnimatedBulletListScene',
  ChecklistScene: 'AnimatedBulletListScene',
  GridScene: 'ConceptMapScene',
  FlowScene: 'ProcessFlowScene',
  QuoteScene: 'QuoteCalloutScene',
  ChartScene: 'BarChartScene',
  MetricsScene: 'MetricCounterGridScene',
  TakeawaysScene: 'SummaryTakeawaysScene'
}
const ITEM_COMPONENTS = new Set([
  'AnimatedBulletListScene',
  'ConceptMapScene',
  'ComparisonSplitScene',
  'TimelineScene',
  'ProcessFlowScene',
  'SummaryTakeawaysScene'
])

export function normalizeVideoComponent(raw: unknown): string {
  const component = String(raw || '').trim()
  if (SUPPORTED_COMPONENT_SET.has(component)) return component
  return COMPONENT_ALIASES[component] || 'AnimatedBulletListScene'
}

function cleanText(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim()
}

function truncateText(value: string, maxChars: number): string {
  const clean = cleanText(value)
  if (clean.length <= maxChars) return clean
  return clean.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '...'
}

function splitNarration(text: string): string[] {
  const clean = cleanText(text)
  if (!clean) return []
  const bySentence = clean
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (bySentence.length >= 2) return bySentence
  const words = clean.split(/\s+/).filter(Boolean)
  if (words.length <= 16) return [clean]
  const targetWords = 12
  const segments: string[] = []
  for (let i = 0; i < words.length; i += targetWords) {
    segments.push(words.slice(i, i + targetWords).join(' '))
  }
  return segments
}

function headingFromText(text: string, fallback: string): string {
  const clean = cleanText(text)
  if (!clean) return fallback
  const withoutLead = clean.replace(/^(?:e|mas|entao|então|assim|alem disso|além disso)[,\s]+/i, '')
  const words = withoutLead.split(/\s+/).slice(0, 7).join(' ')
  return truncateText(words || fallback, 56)
}

function itemsFromText(text: string): string[] {
  const clean = cleanText(text)
  if (!clean) return []
  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((part) => truncateText(part.replace(/^\s*(?:[-*]|\d+[.)])\s*/, ''), 96))
    .filter(Boolean)
  return sentences.length >= 2 ? sentences.slice(0, 4) : []
}

function pickComponent(index: number, total: number): string {
  if (total > 1 && index === total - 1) return 'SummaryTakeawaysScene'
  return FALLBACK_COMPONENTS[index % FALLBACK_COMPONENTS.length]
}

function makeScene(
  id: string,
  component: string,
  heading: string,
  narration: string
): StoryboardScene {
  const cleanNarration = cleanText(narration)
  const cleanHeading = truncateText(cleanText(heading) || headingFromText(cleanNarration, id), 56)
  const items = itemsFromText(cleanNarration)
  if (component === 'TitleHeroScene') {
    return {
      id,
      component: 'TitleHeroScene',
      heading: cleanHeading,
      narration: cleanNarration
    }
  }
  return {
    id,
    component,
    heading: cleanHeading,
    narration: cleanNarration,
    ...(items.length > 0 ? { items } : {})
  }
}

function normalizeScenes(raw: unknown): StoryboardScene[] {
  if (!Array.isArray(raw)) return []
  const out: StoryboardScene[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const scene = item as Record<string, any>
    const heading = cleanText(scene.heading)
    const narration = cleanText(scene.narration)
    if (!heading && !narration) continue
    const id = String(scene.id || `scene-${out.length + 1}`)
    if (seen.has(id)) continue
    seen.add(id)
    const component = normalizeVideoComponent(scene.component)
    const finalHeading = heading || headingFromText(narration, id)
    const finalNarration = narration || finalHeading
    let sceneItems = Array.isArray(scene.items)
      ? scene.items.map((item: unknown) => cleanText(item)).filter(Boolean).slice(0, 6)
      : []
    if (ITEM_COMPONENTS.has(component) && sceneItems.length < 2) {
      const derived = itemsFromText(finalNarration).slice(0, 4)
      if (derived.length > sceneItems.length) sceneItems = derived
    }
    out.push({
      ...scene,
      id,
      component,
      heading: finalHeading,
      narration: finalNarration,
      ...(sceneItems.length > 0 ? { items: sceneItems } : {})
    } as StoryboardScene)
  }
  return out
}

/**
 * Guarantees a multi-scene storyboard even if the model ignores the prompt
 * and returns a single long scene. Existing storyboards with enough scenes are
 * preserved untouched so deliberate LLM storyboards are never rewritten.
 */
export function ensureVideoStoryboard(
  opts: EnsureVideoStoryboardOptions
): { scenes: StoryboardScene[]; expanded: boolean } {
  const minScenes = Math.max(2, opts.minScenes ?? 4)
  const maxScenes = Math.max(minScenes, opts.maxScenes ?? 8)
  let scenes = normalizeScenes(opts.structuredData?.scenes)
  const title = cleanText(
    opts.title || opts.structuredData?.title || opts.structuredData?.deckTitle || opts.fallbackText
  )
  let expanded = false

  if (scenes.length === 1) {
    const only = scenes[0]
    const segments = splitNarration(only.narration)
    if (segments.length >= 2) {
      const firstComponent =
        only.component === 'TitleHeroScene' || !only.component ? 'TitleHeroScene' : only.component
      const nextScenes: StoryboardScene[] = [
        {
          ...only,
          component: firstComponent,
          narration: segments[0],
          ...(firstComponent !== 'TitleHeroScene' ? { items: itemsFromText(segments[0]) } : {})
        }
      ]
      const rest = segments.slice(1, maxScenes)
      for (let i = 0; i < rest.length; i += 1) {
        const total = rest.length
        nextScenes.push(
          makeScene(
            `scene-${nextScenes.length + 1}`,
            pickComponent(i, total),
            headingFromText(rest[i], `${only.heading} ${i + 2}`),
            rest[i]
          )
        )
      }
      scenes = nextScenes
      expanded = true
    }
  }

  if (scenes.length < minScenes) {
    const usedKeys = new Set(scenes.map((scene) => cleanText(scene.narration).slice(0, 90).toLowerCase()))
    const pool: string[] = []
    const isUsableStoryboardText = (text: string): boolean => {
      if (text.length < 30) return false
      if (/%PDF-|endobj|FlateDecode|&(?:[a-z][a-z0-9]+|#\d+|#x[0-9a-f]+);/i.test(text)) return false
      if (text.includes('\uFFFD')) return false
      const letters = text.match(/\p{L}/gu)?.length || 0
      const alnum = text.match(/[\p{L}\p{N}]/gu)?.length || 0
      return letters >= 15 && alnum / text.length >= 0.45
    }
    const pushPool = (raw: unknown) => {
      const clean = cleanText(raw)
      if (!clean || clean.length < 30 || !isUsableStoryboardText(clean)) return
      const sentences = splitNarration(clean)
      for (const segment of sentences) {
        const text = cleanText(segment)
        const key = text.slice(0, 90).toLowerCase()
        if (text.length >= 24 && isUsableStoryboardText(text) && !usedKeys.has(key)) {
          usedKeys.add(key)
          pool.push(truncateText(text, 260))
        }
      }
    }
    for (const chunk of opts.chunks || []) pushPool(chunk?.text)
    pushPool(opts.structuredData?.executiveSummary)
    pushPool(opts.structuredData?.summary)
    pushPool(opts.fallbackText)

    // If there are still no extra texts, split the longest existing narration.
    if (pool.length === 0 && scenes.length > 0) {
      const longest = [...scenes].sort((a, b) => b.narration.length - a.narration.length)[0]
      const segments = splitNarration(longest.narration)
      if (segments.length >= 2) {
        const longestIndex = scenes.indexOf(longest)
        const firstPart = segments[0]
        const rest = segments.slice(1)
        pool.push(...rest)
        scenes[longestIndex] = {
          ...longest,
          narration: firstPart
        }
      }
    }

    let poolIndex = 0
    while (scenes.length < minScenes && poolIndex < pool.length) {
      const text = pool[poolIndex]
      poolIndex += 1
      const ordinal = scenes.length
      if (scenes.length === 0) {
        scenes.push(makeScene(`scene-${ordinal + 1}`, 'TitleHeroScene', title || headingFromText(text, 'Video'), text))
      } else {
        const remaining = minScenes - scenes.length
        scenes.push(
          makeScene(
            `scene-${ordinal + 1}`,
            pickComponent(ordinal - 1, Math.max(1, remaining)),
            headingFromText(text, title || `Cena ${ordinal + 1}`),
            text
          )
        )
      }
      expanded = true
    }

    if (scenes.length === 0 && title) {
      scenes.push(
        makeScene('scene-1', 'TitleHeroScene', title, title),
        makeScene('scene-2', 'AnimatedBulletListScene', title, title)
      )
      expanded = true
    }

    if (scenes.length > 0 && scenes.length < minScenes) {
      // Last resort for very short material: split the longest narration more
      // aggressively until the minimum scene count is reached.
      let guard = 0
      while (scenes.length < minScenes && guard < minScenes * 2) {
        guard += 1
        const index = scenes.reduce(
          (best, scene, i) => (scene.narration.length > scenes[best].narration.length ? i : best),
          0
        )
        const target = scenes[index]
        const words = target.narration.split(/\s+/).filter(Boolean)
        if (words.length < 4) break
        const mid = Math.ceil(words.length / 2)
        const firstText = words.slice(0, mid).join(' ')
        const secondText = words.slice(mid).join(' ')
        scenes[index] = { ...target, narration: firstText }
        scenes.push(
          makeScene(
            `scene-${scenes.length + 1}`,
            pickComponent(scenes.length - 1, minScenes - 1),
            headingFromText(secondText, title || target.heading),
            secondText
          )
        )
        expanded = true
      }
    }
  }

  if (scenes.length > 0 && !scenes.some((scene) => scene.component === 'TitleHeroScene') && expanded) {
    scenes[0] = { ...scenes[0], component: 'TitleHeroScene' }
  }

  return {
    scenes: expanded && scenes.length > maxScenes ? scenes.slice(0, maxScenes) : scenes,
    expanded
  }
}
