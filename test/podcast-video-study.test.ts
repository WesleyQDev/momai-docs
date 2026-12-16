import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { selectDynamicVoicePair, renderPodcastArtifact, buildSilenceWav } from '../src/core/engines/podcast-engine.ts'
import { buildVideoMotionScene, renderSceneSvg, renderVideoArtifact } from '../src/core/engines/video-engine.ts'
import { ensureVideoStoryboard, resolveVideoAspectRatio } from '../src/core/engines/video-storyboard.ts'
import { buildSlotFillPrompt } from '../src/core/llm/prompts/v1/index.ts'
import {
  exportFlashcardsCsvAndAnki,
  renderMindMapOrTimelineSvg,
  renderXlsxWorkbook
} from '../src/core/engines/study-data-engines.ts'
import { templateRegistry } from '../src/core/templates/template-registry.ts'
import type { HostBridge } from '../src/core/types.ts'

const noopBridge: HostBridge = {
  storage: { get: async () => null, set: async () => {}, delete: async () => {}, listKeys: async () => [] },
  collections: {
    insert: async () => ({ id: 1 }),
    list: async () => [],
    count: async () => ({ count: 0 }),
    search: async () => [],
    remove: async () => ({ ok: true }),
    clear: async () => ({ removed: 0 }),
    upsert: async () => ({ id: 1, updated: false }),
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

// Mirror resolveFfmpegBin() in src/core/engines/video-engine.ts so the
// MP4 assertions below are capability-aware: skipped cleanly where no
// ffmpeg binary exists (e.g. CI runners without ffmpeg), still asserted
// wherever ffmpeg is present (TD-16).
function detectFfmpegAvailable(): boolean {
  const candidates = [
    process.env.FFMPEG_PATH,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe') : '',
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe'
  ].filter(Boolean) as string[]
  let bin = 'ffmpeg'
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        bin = candidate
        break
      }
    } catch {}
  }
  try {
    return spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0
  } catch {
    return false
  }
}

const ffmpegAvailable = detectFfmpegAvailable()

describe('Podcast, Video SVG & Study/Data Engines', () => {
  it('selects dynamic voice pair from SDK list without hardcoded voice names', async () => {
    const voices = [
      { id: 'VozA', name: 'Voz A', language: 'pt-BR', gender: 'female' },
      { id: 'VozB', name: 'Voz B', language: 'pt-BR', gender: 'male' }
    ]
    const pair = selectDynamicVoicePair(voices, 'pt-BR')
    expect(pair.voiceA).toBe('VozA')
    expect(pair.voiceB).toBe('VozB')

    const synthMock = vi.fn(async () => ({
      audioBase64: Buffer.from('mock-audio-bytes').toString('base64'),
      mimeType: 'audio/mpeg'
    }))

    const pod = await renderPodcastArtifact({
      bridge: noopBridge,
      tts: {
        listVoices: async () => voices,
        getConfig: async () => ({ engine: 'phonon', voice: 'VozA', speed: 1.0 }),
        synthesize: synthMock
      },
      title: 'Episódio Piloto',
      turns: [
        { id: 't1', speaker: 'hostA', speakerName: 'Ana', text: 'Bem-vindos ao resumo.', citationLocator: 'p. 1' },
        { id: 't2', speaker: 'hostB', speakerName: 'Pedro', text: 'Os dados mostram economia de 28%.', citationLocator: 'p. 2' }
      ]
    })
    expect(synthMock).toHaveBeenCalledTimes(2)
    expect(pod.srtText).toContain('[Ana]')
    expect(pod.transcriptMarkdown).toContain('*(p. 2)*')
  })

  it('renders deterministic SVG scenes for 16:9 and 9:16 video without AI image generation', () => {
    const tokens = templateRegistry.getById('video-quadro-branco')!.designTokens
    const svg169 = renderSceneSvg({
      scene: { id: 's1', component: 'MetricCounterGridScene', heading: 'Resultados', narration: 'Economia de 28%', metrics: [{ label: 'Economia', value: '28%' }] },
      tokens,
      aspectRatio: '16:9',
      sceneIndex: 0,
      totalScenes: 3
    })
    const svg916 = renderSceneSvg({
      scene: { id: 's2', component: 'TimelineScene', heading: 'Fases', narration: 'Etapas', items: ['Etapa 1', 'Etapa 2'] },
      tokens,
      aspectRatio: '9:16',
      sceneIndex: 1,
      totalScenes: 3
    })
    expect(svg169).toContain('viewBox="0 0 1280 720"')
    expect(svg916).toContain('viewBox="0 0 1080 1920"')
  })

  it('expands a single-scene video storyboard into multiple scenes without rewriting full storyboards', () => {
    const single = ensureVideoStoryboard({
      title: 'Matemática básica em números',
      structuredData: {
        title: 'Matemática básica em números',
        scenes: [
          {
            id: 's1',
            component: 'TitleHeroScene',
            heading: 'Da colheita ao Enem',
            narration:
              'Imagine uma colheita de laranjas sendo contada dia a dia. Uma viagem de moto planejada pelo consumo de gasolina. Um reservatório que ainda não está cheio. Nessas situações simples a matemática básica aparece.'
          }
        ]
      }
    })
    expect(single.expanded).toBe(true)
    expect(single.scenes.length).toBeGreaterThanOrEqual(4)
    expect(single.scenes[0].component).toBe('TitleHeroScene')
    expect(single.scenes[0].narration).not.toBe(single.scenes[1].narration)
    expect(new Set(single.scenes.map((scene) => scene.id)).size).toBe(single.scenes.length)

    const fullScenes = [
      { id: 's1', component: 'TitleHeroScene', heading: 'Abertura', narration: 'Primeira cena.' },
      { id: 's2', component: 'AnimatedBulletListScene', heading: 'Um', narration: 'Segunda cena.', items: ['A'] },
      { id: 's3', component: 'ConceptMapScene', heading: 'Dois', narration: 'Terceira cena.', items: ['B'] },
      { id: 's4', component: 'SummaryTakeawaysScene', heading: 'Fim', narration: 'Quarta cena.', items: ['C'] }
    ]
    const kept = ensureVideoStoryboard({
      title: 'Teste',
      structuredData: { scenes: fullScenes }
    })
    expect(kept.expanded).toBe(false)
    expect(kept.scenes.map((scene) => scene.id)).toEqual(['s1', 's2', 's3', 's4'])
    expect(kept.scenes.map((scene) => scene.component)).toEqual(fullScenes.map((scene) => scene.component))
  })

  it('normalizes unsupported scene components and fills missing list items from narration', () => {
    const normalized = ensureVideoStoryboard({
      title: 'Teste',
      structuredData: {
        scenes: [
          { id: 's1', component: 'TitleHeroScene', heading: 'Abertura', narration: 'Primeira cena.' },
          {
            id: 's2',
            component: 'CardGridScene',
            heading: 'Cards',
            narration: 'Primeiro ponto importante. Segundo ponto importante claro.'
          },
          {
            id: 's3',
            component: 'StepsScene',
            heading: 'Passos',
            narration: 'Etapa um do processo. Etapa dois do processo.'
          },
          { id: 's4', component: 'WorkedExampleScene', heading: 'Exemplo', narration: 'Veja o exemplo resolvido.' }
        ]
      }
    })
    expect(normalized.scenes.map((scene) => scene.component)).toEqual([
      'TitleHeroScene',
      'AnimatedBulletListScene',
      'ProcessFlowScene',
      'AnimatedBulletListScene'
    ])
    expect(normalized.scenes[1].items).toEqual([
      'Primeiro ponto importante.',
      'Segundo ponto importante claro.'
    ])
    expect(normalized.scenes[2].items).toHaveLength(2)
  })

  it('builds layered motion scenes with ambience and staggered kinetic reveals', () => {
    const tokens = templateRegistry.getById('video-dados')!.designTokens
    const motion = buildVideoMotionScene({
      scene: {
        id: 's2',
        component: 'MetricCounterGridScene',
        heading: 'Quatro operações, sem decorar à toa',
        narration: 'Na feira, três pacotes com quatro maçãs são quanto?',
        metrics: [
          { label: 'Valor total da conta', value: '90' },
          { label: 'Número de amigos', value: '3' },
          { label: 'Reais para cada amigo', value: '30' }
        ]
      },
      tokens,
      aspectRatio: '16:9',
      sceneIndex: 1,
      totalScenes: 6,
      layoutPreset: 'tech_dark'
    })
    expect(motion.backgroundSvg).toContain('<svg')
    expect(motion.layers.some((layer) => layer.continuous)).toBe(true)
    expect(motion.layers.some((layer) => layer.sweep)).toBe(true)
    expect(motion.layers.some((layer) => layer.id === 'header')).toBe(true)
    const metricDelays = motion.layers.filter((layer) => layer.id.startsWith('metric-')).map((layer) => layer.delay)
    expect(metricDelays).toHaveLength(3)
    expect(new Set(metricDelays).size).toBe(3)
    expect(motion.layers.filter((layer) => layer.id.startsWith('metric-')).every((layer) => (layer.fromY || 0) > 0)).toBe(true)
  })

  it('defaults videos to horizontal 16:9 unless vertical is requested', () => {
    expect(
      resolveVideoAspectRatio({
        templateId: 'video-dados',
        templateOrientation: 'landscape',
        text: 'Frações sem medo: aprenda com pizza, bolo e dinheiro'
      })
    ).toBe('16:9')
    expect(resolveVideoAspectRatio({ templateId: 'video-vertical', templateOrientation: 'portrait' })).toBe('9:16')
    expect(resolveVideoAspectRatio({ text: 'Faça um vídeo vertical sobre frações' })).toBe('9:16')
    expect(resolveVideoAspectRatio({ text: 'Shorts para TikTok sobre matemática' })).toBe('9:16')
    expect(
      resolveVideoAspectRatio({ templateId: 'video-vertical', templateOrientation: 'portrait', text: 'Quero horizontal 16:9' })
    ).toBe('16:9')
  })

  it('adds storyboard quality rules for video prompts', () => {
    const prompt = buildSlotFillPrompt({
      toolId: 'video',
      templateName: 'Vídeo Teste',
      styleGuide: 'Narração clara.',
      slots: templateRegistry.getById('video-quadro-branco')!.slots,
      contextBlocks: 'Fonte sobre matemática básica.',
      instructions: 'Explique matemática básica para o Enem.'
    })
    expect(prompt).toContain('VIDEO STORYBOARD QUALITY')
    expect(prompt).toContain('Never output a single-scene video')
    expect(prompt).toContain('5 to 7 distinct scenes')
    expect(prompt).toContain('"aspectRatio": "16:9"')
  })

  it('fails loudly instead of outputting a mute video when every TTS call fails', async () => {
    const tokens = templateRegistry.getById('video-quadro-branco')!.designTokens
    await expect(
      renderVideoArtifact({
        tts: {
          listVoices: async () => [],
          getConfig: async () => ({ engine: 'phonon', voice: 'VozA', speed: 1.0 }),
          synthesize: async () => {
            throw new Error('TTS HTTP 403')
          }
        },
        title: 'Vídeo sem áudio',
        aspectRatio: '16:9',
        disableRemoteImages: true,
        scenes: [
          { id: 's1', component: 'TitleHeroScene', heading: 'Abertura', narration: 'Primeira cena.' },
          { id: 's2', component: 'AnimatedBulletListScene', heading: 'Fim', narration: 'Segunda cena.', items: ['A'] }
        ],
        tokens
      })
    ).rejects.toThrow(/TTS HTTP 403/)
  })

  it.skipIf(!ffmpegAvailable)('renders MP4 video with audio and MP3 track from SVG scenes with illustrative images via PNG rasterization', async () => {
    const tokens = templateRegistry.getById('video-quadro-branco')!.designTokens
    const wavBase64 = buildSilenceWav(1600).toString('base64')
    // 1x1 transparent PNG data URL to verify embedded <image> rasterization inside SVG -> PNG -> MP4
    const samplePng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const res = await renderVideoArtifact({
      tts: {
        listVoices: async () => [],
        getConfig: async () => ({ engine: 'phonon', voice: 'VozA', speed: 1.0 }),
        synthesize: async () => ({ audioBase64: wavBase64, mimeType: 'audio/wav' })
      },
      title: 'Vídeo Teste',
      aspectRatio: '16:9',
      disableRemoteImages: true,
      attachments: [{ name: 'tema.png', base64: samplePng }],
      scenes: [
        {
          id: 's1',
          component: 'TitleHeroScene',
          heading: 'Introdução',
          narration: 'Bem-vindo ao vídeo explicativo.'
        },
        {
          id: 's2',
          component: 'AnimatedBulletListScene',
          heading: 'Pontos principais',
          narration: 'Primeiro ponto importante.',
          items: ['Item A', 'Item B']
        }
      ],
      tokens
    })

    expect(res.previewSvgs).toHaveLength(2)
    expect(res.previewSvgs[0]).toContain('<image href="data:image/png;base64,')
    expect(res.srtText).toContain('Bem-vindo ao vídeo explicativo.')
    expect(res.ffmpegAvailable).toBe(true)
    expect(res.mp4Buffer).not.toBeNull()
    expect(res.mp4Buffer!.subarray(4, 8).toString('ascii')).toBe('ftyp')
    expect(res.mp3Buffer).not.toBeNull()
    expect(res.mp3Buffer!.length).toBeGreaterThan(100)
  }, 60000)

  it('exports XLSX workbook, MindMap SVG and Anki/CSV flashcards', () => {
    const xlsx = renderXlsxWorkbook({
      sheets: [{ name: 'Métricas', headers: ['Unidade', 'Economia'], rows: [['Piloto', 420000]], summaryFormulaRow: true }]
    })
    expect(xlsx.subarray(0, 2).toString()).toBe('PK')

    const tokens = templateRegistry.getById('mindmap-radial')!.designTokens
    const mm = renderMindMapOrTimelineSvg({
      rootLabel: 'Eficiência',
      mode: 'mindmap',
      nodes: [{ id: 'n1', label: 'LED' }, { id: 'n2', label: 'Solar' }],
      tokens
    })
    expect(mm.svg).toContain('<svg')
    expect(mm.qaReport.passed).toBe(true)

    const fc = exportFlashcardsCsvAndAnki({
      deckTitle: 'Revisão',
      cards: [{ front: 'Qual a economia?', back: '28%', citationLocator: 'p. 1' }]
    })
    expect(fc.ankiTsvText).toContain('Qual a economia?\t28% (p. 1)')

    const quizExport = exportFlashcardsCsvAndAnki({
      deckTitle: 'Quiz',
      cards: [{
        front: 'Qual o padrão?',
        options: ['A', 'B', 'C', 'D'],
        correctIndex: 1,
        explanation: 'Porque B é correto.',
        citationLocator: 'p. 2'
      }]
    })
    expect(quizExport.csvText).toContain('"Qual o padrão?","B","Porque B é correto.","p. 2"')
    expect(quizExport.ankiTsvText).toContain('Qual o padrão?\tB (p. 2)')
  })

  it('renders clean cover without duplicate header and alternates female/male voices for 2-speaker video', async () => {
    const tokens = templateRegistry.getById('video-quadro-branco')!.designTokens
    const wavBase64 = buildSilenceWav(1200).toString('base64')
    const synthCalls: string[] = []
    const res = await renderVideoArtifact({
      tts: {
        listVoices: async () => [
          { id: 'pt_BR-faber-medium', name: 'Faber', gender: 'male', language: 'pt-BR' },
          { id: 'pt_BR-maria-medium', name: 'Maria', gender: 'female', language: 'pt-BR' }
        ],
        getConfig: async () => ({ engine: 'phonon', voice: 'pt_BR-faber-medium', speed: 1.0 }),
        synthesize: async (o) => {
          synthCalls.push(o.voice || '')
          return { audioBase64: wavBase64, mimeType: 'audio/wav' }
        }
      },
      title: 'Comparativo Técnico Visual',
      aspectRatio: '16:9',
      speakerCount: 2,
      disableRemoteImages: true,
      scenes: [
        { id: 's1', component: 'TitleHeroScene', heading: 'Comparativo Técnico Visual', narration: 'Introdução clara.' },
        { id: 's2', component: 'AnimatedBulletListScene', heading: 'Etapas', narration: 'Segunda fala.', items: ['Passo 1', 'Passo 2'] }
      ],
      tokens
    })

    expect(res.previewSvgs[0]).toContain('APRESENTAÇÃO')
    expect(res.previewSvgs[0]).not.toContain('1 / 2')
    expect(res.previewSvgs[1]).not.toContain('2 / 2')
    expect(synthCalls).toEqual(['pt_BR-maria-medium', 'pt_BR-faber-medium'])
  }, 60000)
})
