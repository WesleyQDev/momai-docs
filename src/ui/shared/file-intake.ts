export interface FileLikeForIntake {
  name?: string
  type?: string
  size?: number
}

export interface FileIntakePolicy {
  maxBytes: number
  /** Lower-case extensions including the dot, e.g. ['.pdf', '.docx']. */
  acceptExtensions?: string[]
  /** Accepted MIME prefixes, e.g. ['image/']. */
  acceptMimePrefixes?: string[]
  /** Accepted exact MIME types. */
  acceptMimeTypes?: string[]
}

export type FileIntakeError =
  | { code: 'too_large'; maxBytes: number; maxMb: number }
  | { code: 'unsupported_type'; fileName: string }
  | null

export function fileExtension(name?: string): string {
  const value = String(name || '').trim().toLowerCase()
  const idx = value.lastIndexOf('.')
  return idx >= 0 ? value.slice(idx) : ''
}

export function validateFileForIntake(file: FileLikeForIntake | null | undefined, policy: FileIntakePolicy): FileIntakeError {
  if (!file) return null
  const size = typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0
  if (policy.maxBytes > 0 && size > policy.maxBytes) {
    const maxMb = Math.max(1, Math.round((policy.maxBytes / (1024 * 1024)) * 10) / 10)
    return { code: 'too_large', maxBytes: policy.maxBytes, maxMb }
  }
  const ext = fileExtension(file.name)
  const mime = String(file.type || '').toLowerCase()
  const hasExtensionRule = Boolean(policy.acceptExtensions && policy.acceptExtensions.length > 0)
  const hasMimeRule = Boolean(
    (policy.acceptMimePrefixes && policy.acceptMimePrefixes.length > 0) ||
      (policy.acceptMimeTypes && policy.acceptMimeTypes.length > 0)
  )
  if (!hasExtensionRule && !hasMimeRule) return null
  const extensionOk = hasExtensionRule && ext ? policy.acceptExtensions!.includes(ext) : false
  const mimeOk =
    mime &&
    ((policy.acceptMimeTypes || []).some((type) => mime === type.toLowerCase()) ||
      (policy.acceptMimePrefixes || []).some((prefix) => mime.startsWith(prefix.toLowerCase())))
  if (!extensionOk && !mimeOk) {
    return { code: 'unsupported_type', fileName: file.name || '' }
  }
  return null
}

export type IntakeTranslator = (text: string, vars?: Record<string, string | number>) => string

export function formatFileIntakeError(error: FileIntakeError, t: IntakeTranslator): string {
  if (!error) return ''
  if (error.code === 'too_large') {
    return t('Arquivo muito grande. Tamanho máximo: {max} MB.', { max: error.maxMb })
  }
  return t('Tipo de arquivo não suportado: {name}', { name: error.fileName })
}

export const FILE_INTAKE_POLICIES = {
  brandDocument: {
    maxBytes: 25 * 1024 * 1024,
    acceptExtensions: ['.docx', '.pdf'],
    acceptMimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ]
  },
  brandImage: {
    maxBytes: 5 * 1024 * 1024,
    acceptExtensions: ['.png', '.jpg', '.jpeg', '.webp'],
    acceptMimePrefixes: ['image/png', 'image/jpeg', 'image/webp']
  },
  chatAttachment: {
    maxBytes: 15 * 1024 * 1024,
    acceptExtensions: ['.pdf', '.docx', '.pptx', '.xlsx', '.csv', '.txt', '.md', '.png', '.jpg', '.jpeg', '.webp', '.gif'],
    acceptMimePrefixes: ['image/'],
    acceptMimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/csv',
      'text/plain',
      'text/markdown'
    ]
  },
  sourceFile: {
    maxBytes: 50 * 1024 * 1024,
    acceptExtensions: ['.pdf', '.docx', '.xlsx', '.pptx', '.txt', '.md', '.markdown'],
    acceptMimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'text/plain',
      'text/markdown'
    ]
  },
  documentImage: {
    maxBytes: 10 * 1024 * 1024,
    acceptExtensions: ['.png', '.jpg', '.jpeg'],
    acceptMimeTypes: ['image/png', 'image/jpeg']
  }
} satisfies Record<string, FileIntakePolicy>
