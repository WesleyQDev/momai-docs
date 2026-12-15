import { randomUUID } from 'node:crypto'
import { strFromU8 } from 'fflate'
import type { HostBridge, SlotConstraint, TemplateManifest, ToolId } from '../types.ts'
import { normalizeLocale, type DocsLocale } from '../i18n.ts'
import { translateCore } from '../translate.ts'
import { unzipBounded } from '../rag/bounded-zip.ts'

export interface ImportedTemplateAnalysis {
  fileName: string
  format: 'docx' | 'pptx'
  detectedPlaceholders: string[]
  detectedHeadings: string[]
  slideCount?: number
  suggestedToolId: ToolId
  suggestedSlots: SlotConstraint[]
}

const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_.-]+)\}\}|<<([a-zA-Z0-9_.-]+)>>|_{4,}/g
export const MAX_CUSTOM_TEMPLATE_BYTES = 20 * 1024 * 1024

export function sanitizeCustomTemplateFileName(raw: string): string {
  const base = String(raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .pop() || ''
  return base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 255)
}

export function parseCustomTemplateFileName(raw: string): { fileName: string; ext: 'docx' | 'pptx' } {
  const fileName = sanitizeCustomTemplateFileName(raw)
  const match = /\.([a-z0-9]+)$/i.exec(fileName)
  const ext = (match?.[1] || '').toLowerCase()
  if (!fileName || (ext !== 'docx' && ext !== 'pptx')) {
    throw new Error('Formato de template inválido. Use um arquivo .docx ou .pptx.')
  }
  return { fileName, ext }
}

export function analyzeUserTemplateFile(fileName: string, buffer: Buffer, locale?: DocsLocale): ImportedTemplateAnalysis {
  const resolvedLocale = normalizeLocale(locale)
  const tr = (text: string, vars?: Record<string, string | number>) => translateCore(resolvedLocale, text, vars)
  const { fileName: safeFileName, ext } = parseCustomTemplateFileName(fileName)
  if (!buffer || buffer.byteLength > MAX_CUSTOM_TEMPLATE_BYTES) {
    throw new Error(tr('Arquivo de template excede o limite de tamanho permitido.'))
  }
  const format: 'docx' | 'pptx' = ext === 'pptx' ? 'pptx' : 'docx'
  const files = unzipBounded(buffer)
  const placeholders = new Set<string>()
  const headings: string[] = []
  let blankIndex = 1

  if (format === 'docx') {
    const xml = files['word/document.xml'] ? strFromU8(files['word/document.xml']) : ''
    for (const m of xml.matchAll(PLACEHOLDER_RE)) {
      const name = (m[1] || m[2] || `campo_${blankIndex++}`).trim()
      placeholders.add(name)
    }
    for (const para of xml.split(/<\/w:p>/i)) {
      if (/Heading|Título/i.test(para)) {
        const text = (para.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) || [])
          .map((t) => t.replace(/<[^>]+>/g, ''))
          .join('')
          .trim()
        if (text) headings.push(text)
      }
    }
  } else {
    const slideKeys = Object.keys(files).filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    for (const key of slideKeys) {
      const xml = strFromU8(files[key])
      for (const m of xml.matchAll(PLACEHOLDER_RE)) {
        const name = (m[1] || m[2] || `slide_campo_${blankIndex++}`).trim()
        placeholders.add(name)
      }
    }
    const suggestedSlots: SlotConstraint[] = [
      ...Array.from(placeholders).map((p) => ({
        key: p,
        label: p,
        type: 'string' as const,
        required: true,
        maxChars: 240,
        description: tr('Valor para preencher o placeholder {{placeholder}} no slide', { placeholder: p })
      })),
      {
        key: 'slides',
        label: tr('Slides adicionais'),
        type: 'object[]',
        required: false,
        maxItems: 15,
        description: tr('Conteúdo estruturado dos slides')
      }
    ]
    return {
      fileName: safeFileName,
      format,
      detectedPlaceholders: Array.from(placeholders),
      detectedHeadings: headings,
      slideCount: slideKeys.length,
      suggestedToolId: 'pptx',
      suggestedSlots
    }
  }

  const hasLetterheadSignals =
    Object.keys(files).some((k) => /^word\/header\d*\.xml$/i.test(k)) ||
    placeholders.size > 0
  const suggestedToolId: ToolId = hasLetterheadSignals ? 'letterhead' : 'report'
  const suggestedSlots: SlotConstraint[] = [
    ...Array.from(placeholders).map((p) => ({
      key: p,
      label: p,
      type: 'string' as const,
      required: true,
      maxChars: 300,
      description: tr('Valor para preencher {{placeholder}}', { placeholder: p })
    })),
    {
      key: 'paragraphs',
      label: tr('Corpo do Documento'),
      type: 'string[]',
      required: true,
      maxItems: 14,
      description: tr('Parágrafos principais baseados nas fontes')
    }
  ]

  return {
    fileName: safeFileName,
    format,
    detectedPlaceholders: Array.from(placeholders),
    detectedHeadings: headings,
    suggestedToolId,
    suggestedSlots
  }
}

function canonicalizeCustomSlots(slots: SlotConstraint[], toolId: ToolId): SlotConstraint[] {
  return slots.map((slot) => {
    if (slot.key === 'slides') {
      return { ...slot, label: 'Slides adicionais', description: 'Conteúdo estruturado dos slides' }
    }
    if (slot.key === 'paragraphs') {
      return { ...slot, label: 'Corpo do Documento', description: 'Parágrafos principais baseados nas fontes' }
    }
    return {
      ...slot,
      description:
        toolId === 'pptx'
          ? `Valor para preencher o placeholder {{${slot.key}}} no slide`
          : `Valor para preencher {{${slot.key}}}`
    }
  })
}

export async function saveCustomUserTemplate(opts: {
  bridge: HostBridge
  name: string
  toolId: ToolId
  fileName: string
  buffer: Buffer
  slots: SlotConstraint[]
  locale?: DocsLocale
}): Promise<TemplateManifest> {
  const { fileName: safeFileName, ext } = parseCustomTemplateFileName(opts.fileName)
  if (!opts.buffer || opts.buffer.byteLength > MAX_CUSTOM_TEMPLATE_BYTES) {
    const resolvedLocale = normalizeLocale(opts.locale)
    throw new Error(translateCore(resolvedLocale, 'Arquivo de template excede o limite de tamanho permitido.'))
  }
  const id = `custom-${randomUUID().slice(0, 8)}`
  const relPath = `custom-templates/${id}.${ext}`
  const writeResult = await opts.bridge.sessionFiles.write(relPath, opts.buffer)
  if (writeResult && writeResult.ok === false) {
    throw new Error('Não foi possível armazenar o template personalizado.')
  }

  const manifest: TemplateManifest = {
    id,
    toolId: opts.toolId,
    name: opts.name || safeFileName,
    description: `Template personalizado importado (${safeFileName})`,
    category: 'personalizado',
    locales: ['pt-BR', 'en-US', 'es', 'fr', 'de', 'it'],
    orientation: opts.toolId === 'pptx' ? 'landscape' : 'portrait',
    pageFormat: opts.toolId === 'pptx' ? '16:9' : 'A4',
    version: '1.0.0',
    isCustomUserTemplate: true,
    customFilePath: relPath,
    license: {
      spdx: 'USER-OWNED',
      name: 'Template fornecido pelo usuário',
      author: 'Usuário',
      url: '',
      commercialUseAllowed: true,
      attributionRequired: false
    },
    designTokens: {
      primary: '#1E3A8A',
      secondary: '#334155',
      accent: '#7C3AED',
      surface: '#FFFFFF',
      surfaceAlt: '#F8FAFC',
      textPrimary: '#0F172A',
      textMuted: '#475569',
      border: '#CBD5E1',
      headingFont: 'Inter',
      bodyFont: 'Inter',
      monoFont: 'JetBrains Mono'
    },
    slots: canonicalizeCustomSlots(opts.slots, opts.toolId),
    styleGuideForAgent: 'Fill the detected slots in the custom template while preserving its original style.'
  }

  const list = ((await opts.bridge.storage.get<TemplateManifest[]>('custom_templates')) || []).filter(
    (t) => t.id !== id
  )
  list.push(manifest)
  await opts.bridge.storage.set('custom_templates', list)
  return manifest
}
