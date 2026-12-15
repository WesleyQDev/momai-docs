import fs from 'node:fs/promises'
import path from 'node:path'

function codedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function isMissingFsError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as any).code === 'ENOENT')
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !path.isAbsolute(rel))
}

function isStrictlyInside(root: string, candidate: string): boolean {
  return candidate !== root && isInsideOrEqual(root, candidate)
}

export interface CreateIpcStorageOptions {
  send?: (msg: unknown) => boolean | void
  onResponse?: (fn: (msg: any) => void) => void
  storageDir?: string
  timeoutMs?: number
  /** Test/integration override for the session-files root (defaults to <storageDir>/session-files). */
  sessionFilesDir?: string
  /** Test/integration override for the legacy <storageDir>/files root. */
  legacyStorageDir?: string
}

export function createIpcDocsStorage({
  send,
  onResponse,
  storageDir,
  timeoutMs = 30000,
  sessionFilesDir,
  legacyStorageDir
}: CreateIpcStorageOptions = {}) {
  let seq = 0
  const pending = new Map<
    string,
    { resolve: (value: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >()

  onResponse?.((msg) => {
    if (!msg || msg.type !== 'storage-response' || !msg.requestId) return
    const entry = pending.get(msg.requestId)
    if (!entry) return
    pending.delete(msg.requestId)
    clearTimeout(entry.timer)
    const result = msg.result || {}
    if (result.ok === false) {
      entry.reject(codedError(result.errorCode || 'storage_error', result.error || 'storage request failed'))
      return
    }
    entry.resolve(result.value)
  })

  function call(method: string, args: unknown[]): Promise<any> {
    if (typeof send !== 'function') {
      return Promise.reject(
        codedError('ipc_unavailable', `Storage IPC unavailable for ${method}: process.send is not available`)
      )
    }
    return new Promise((resolve, reject) => {
      const requestId = `docs-${Date.now()}.${seq++}`
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error(`storage IPC timeout: ${method}`))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      pending.set(requestId, { resolve, reject, timer })
      try {
        const delivered = send({
          type: 'storage-request',
          requestId,
          method,
          args,
          extensionId: 'momai-docs'
        })
        if (delivered === false) {
          pending.delete(requestId)
          clearTimeout(timer)
          reject(
            codedError('ipc_unavailable', `Storage IPC unavailable for ${method}: process.send is not available`)
          )
        }
      } catch (err: any) {
        pending.delete(requestId)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  function area<T extends Record<string, (...args: any[]) => Promise<any>>>(
    prefix: string,
    methods: Array<keyof T & string>
  ): T {
    return Object.fromEntries(
      methods.map((name) => [name, (...args: unknown[]) => call(`${prefix}.${name}`, args)])
    ) as T
  }

  const storageMethods = area<any>('storage', [
    'get',
    'set',
    'getMany',
    'setMany',
    'delete',
    'listKeys',
    'migrate'
  ])

  const resolvedStorageDir = storageDir && storageDir.trim() ? path.resolve(storageDir) : ''
  const baseRoot = sessionFilesDir
    ? path.resolve(sessionFilesDir)
    : resolvedStorageDir
      ? path.resolve(resolvedStorageDir, 'session-files')
      : ''
  const legacyRoot = legacyStorageDir
    ? path.resolve(legacyStorageDir)
    : resolvedStorageDir
      ? path.resolve(resolvedStorageDir, 'files')
      : ''

  function requireSessionRoot(): string {
    if (!baseRoot) {
      throw codedError(
        'storage_dir_unavailable',
        'Session files require MOMAI_EXTENSION_STORAGE_DIR (expected <storageDir>/session-files).'
      )
    }
    return baseRoot
  }

  function normalizeRelativePath(relPath: string): string {
    const raw = String(relPath ?? '').replace(/\\/g, '/')
    if (!raw || raw.includes('\0')) {
      throw codedError('invalid_path', `Invalid session file path: ${relPath}`)
    }
    if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) {
      throw codedError('invalid_path', `Invalid session file path: ${relPath}`)
    }
    const segments = raw.split('/')
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
      throw codedError('invalid_path', `Invalid session file path: ${relPath}`)
    }
    return segments.join('/')
  }

  function resolveTarget(root: string, relPath: string): { normalized: string; target: string } {
    const normalized = normalizeRelativePath(relPath)
    const target = path.resolve(root, normalized)
    if (!isStrictlyInside(root, target)) {
      throw codedError('invalid_path', `Invalid session file path: ${relPath}`)
    }
    return { normalized, target }
  }

  async function ensureRealRoot(root: string): Promise<string> {
    await fs.mkdir(root, { recursive: true })
    return await fs.realpath(root)
  }

  async function assertSafeExistingLeaf(rootReal: string, target: string): Promise<string> {
    const stat = await fs.lstat(target)
    if (stat.isSymbolicLink()) {
      throw codedError('invalid_path', `Symbolic links are not allowed in session files: ${target}`)
    }
    if (!stat.isFile()) {
      throw codedError('invalid_path', `Session file is not a regular file: ${target}`)
    }
    const real = await fs.realpath(target)
    if (!isStrictlyInside(rootReal, real)) {
      throw codedError('invalid_path', `Session file escapes storage root: ${target}`)
    }
    return real
  }

  async function readCurrent(relPath: string): Promise<Buffer | null> {
    const root = requireSessionRoot()
    const rootReal = await ensureRealRoot(root)
    const { target } = resolveTarget(rootReal, relPath)
    const parentDir = path.dirname(target)
    let parentReal: string
    try {
      parentReal = await fs.realpath(parentDir)
    } catch (err) {
      if (isMissingFsError(err)) return null
      throw err
    }
    if (!isInsideOrEqual(rootReal, parentReal)) {
      throw codedError('invalid_path', `Session file parent escapes storage root: ${relPath}`)
    }
    const finalTarget = path.join(parentReal, path.basename(target))
    let stat
    try {
      stat = await fs.lstat(finalTarget)
    } catch (err) {
      if (isMissingFsError(err)) return null
      throw err
    }
    if (stat.isSymbolicLink()) {
      throw codedError('invalid_path', `Symbolic links are not allowed in session files: ${relPath}`)
    }
    if (!stat.isFile()) return null
    const safePath = await assertSafeExistingLeaf(rootReal, finalTarget)
    return await fs.readFile(safePath)
  }

  async function writeCurrent(relPath: string, data: Uint8Array | Buffer | string): Promise<void> {
    const root = requireSessionRoot()
    const rootReal = await ensureRealRoot(root)
    const { target } = resolveTarget(rootReal, relPath)
    const parentDir = path.dirname(target)
    await fs.mkdir(parentDir, { recursive: true })
    const parentReal = await fs.realpath(parentDir)
    if (!isInsideOrEqual(rootReal, parentReal)) {
      throw codedError('invalid_path', `Session file parent escapes storage root: ${relPath}`)
    }
    const finalTarget = path.join(parentReal, path.basename(target))
    try {
      const stat = await fs.lstat(finalTarget)
      if (stat.isSymbolicLink()) {
        throw codedError('invalid_path', `Symbolic links are not allowed in session files: ${relPath}`)
      }
      const real = await fs.realpath(finalTarget)
      if (!isStrictlyInside(rootReal, real)) {
        throw codedError('invalid_path', `Session file escapes storage root: ${relPath}`)
      }
    } catch (err) {
      if (!isMissingFsError(err)) throw err
    }
    await fs.writeFile(finalTarget, typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
  }

  async function removeCurrent(relPath: string): Promise<void> {
    const root = requireSessionRoot()
    const rootReal = await ensureRealRoot(root)
    const { target } = resolveTarget(rootReal, relPath)
    const parentDir = path.dirname(target)
    let parentReal: string
    try {
      parentReal = await fs.realpath(parentDir)
    } catch (err) {
      if (isMissingFsError(err)) return
      throw err
    }
    if (!isInsideOrEqual(rootReal, parentReal)) {
      throw codedError('invalid_path', `Session file parent escapes storage root: ${relPath}`)
    }
    const finalTarget = path.join(parentReal, path.basename(target))
    const stat = await fs.lstat(finalTarget).catch((err) => {
      if (isMissingFsError(err)) return null
      throw err
    })
    if (!stat) return
    if (stat.isSymbolicLink()) {
      throw codedError('invalid_path', `Symbolic links are not allowed in session files: ${relPath}`)
    }
    const real = await fs.realpath(finalTarget)
    if (!isStrictlyInside(rootReal, real)) {
      throw codedError('invalid_path', `Session file escapes storage root: ${relPath}`)
    }
    await fs.rm(finalTarget, { force: true })
  }

  async function findLegacyDiskFile(
    relPath: string
  ): Promise<{ buffer: Buffer; legacyPath: string } | null> {
    if (!legacyRoot) return null
    const rootReal = await fs.realpath(legacyRoot).catch((err) => {
      if (isMissingFsError(err)) return null
      throw err
    })
    if (!rootReal) return null
    const { target } = resolveTarget(rootReal, relPath)
    let parentReal: string
    try {
      parentReal = await fs.realpath(path.dirname(target))
    } catch (err) {
      if (isMissingFsError(err)) return null
      throw err
    }
    if (!isInsideOrEqual(rootReal, parentReal)) return null
    const finalTarget = path.join(parentReal, path.basename(target))
    const stat = await fs.lstat(finalTarget).catch((err) => {
      if (isMissingFsError(err)) return null
      throw err
    })
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null
    const real = await fs.realpath(finalTarget)
    if (!isStrictlyInside(rootReal, real)) return null
    return { buffer: await fs.readFile(real), legacyPath: finalTarget }
  }

  async function removeLegacyDiskFile(relPath: string): Promise<void> {
    if (!legacyRoot) return
    const rootReal = await fs.realpath(legacyRoot).catch(() => null)
    if (!rootReal) return
    try {
      const { target } = resolveTarget(rootReal, relPath)
      const parentReal = await fs.realpath(path.dirname(target)).catch(() => null)
      if (!parentReal || !isInsideOrEqual(rootReal, parentReal)) return
      const finalTarget = path.join(parentReal, path.basename(target))
      const stat = await fs.lstat(finalTarget).catch(() => null)
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) return
      const real = await fs.realpath(finalTarget).catch(() => null)
      if (!real || !isStrictlyInside(rootReal, real)) return
      await fs.rm(finalTarget, { force: true })
    } catch {
      // Best-effort legacy cleanup.
    }
  }

  async function readLegacyKv(relPath: string): Promise<Buffer | null> {
    if (typeof send !== 'function') return null
    const key = `__file:${relPath}`
    try {
      const b64 = await call('storage.get', [key])
      if (typeof b64 !== 'string') return null
      const buffer = Buffer.from(b64, 'base64')
      await writeCurrent(relPath, buffer)
      await call('storage.delete', [key]).catch(() => {})
      return buffer
    } catch {
      return null
    }
  }

  async function migrateLegacyDiskFiles(prefix: string): Promise<void> {
    if (!legacyRoot) return
    const rootReal = await fs.realpath(legacyRoot).catch(() => null)
    if (!rootReal) return
    const walk = async (dir: string): Promise<void> => {
      let entries: any[] = []
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
          continue
        }
        if (!entry.isFile()) continue
        const rel = path.relative(rootReal, full).replace(/\\/g, '/')
        if (prefix && !rel.startsWith(prefix)) continue
        try {
          const real = await fs.realpath(full)
          if (!isStrictlyInside(rootReal, real)) continue
          const buffer = await fs.readFile(real)
          await writeCurrent(rel, buffer)
          await fs.rm(full, { force: true })
        } catch {
          // Leave unreadable legacy files for a later attempt.
        }
      }
    }
    await walk(rootReal)
  }

  return {
    storage: {
      storageDir: resolvedStorageDir || storageDir,
      get: storageMethods.get,
      set: async (key: string, value: unknown, opts?: { version?: string; ttlMs?: number }) => {
        await call('storage.set', opts === undefined ? [key, value] : [key, value, opts])
      },
      getMany: storageMethods.getMany,
      setMany: storageMethods.setMany,
      delete: async (key: string, opts?: { version?: string }) => {
        await call('storage.delete', opts === undefined ? [key] : [key, opts])
      },
      listKeys: storageMethods.listKeys,
      migrate: storageMethods.migrate
    },
    collections: area<any>('collections', [
      'insert',
      'list',
      'count',
      'search',
      'remove',
      'clear',
      'upsert',
      'upsertMany'
    ]),
    sessionFiles: {
      async write(relPath: string, data: Uint8Array | Buffer | string): Promise<{ ok: boolean; path: string }> {
        const normalized = normalizeRelativePath(relPath)
        await writeCurrent(normalized, data)
        await removeLegacyDiskFile(normalized)
        return { ok: true, path: normalized }
      },
      async read(relPath: string): Promise<{ bytes: Uint8Array; text: string }> {
        const normalized = normalizeRelativePath(relPath)
        let buf = await readCurrent(normalized)
        if (!buf) {
          const legacy = await findLegacyDiskFile(normalized)
          if (legacy) {
            await writeCurrent(normalized, legacy.buffer)
            await fs.rm(legacy.legacyPath, { force: true }).catch(() => {})
            buf = legacy.buffer
          }
        }
        if (!buf) {
          buf = await readLegacyKv(normalized)
        }
        if (!buf) throw codedError('not_found', `File not found: ${relPath}`)
        return { bytes: new Uint8Array(buf), text: buf.toString('utf8') }
      },
      async list(prefix = ''): Promise<string[]> {
        const normalizedPrefix = String(prefix || '').replace(/\\/g, '/').replace(/^\/+/, '')
        const root = requireSessionRoot()
        await ensureRealRoot(root)
        await migrateLegacyDiskFiles(normalizedPrefix)
        const rootReal = await ensureRealRoot(root)
        const out = new Set<string>()
        const walk = async (dir: string): Promise<void> => {
          let entries: any[] = []
          try {
            entries = await fs.readdir(dir, { withFileTypes: true })
          } catch {
            return
          }
          for (const entry of entries) {
            if (entry.isSymbolicLink()) continue
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) {
              await walk(full)
            } else if (entry.isFile()) {
              const rel = path.relative(rootReal, full).replace(/\\/g, '/')
              if (!normalizedPrefix || rel.startsWith(normalizedPrefix)) out.add(rel)
            }
          }
        }
        await walk(rootReal)
        if (typeof send === 'function') {
          try {
            const keys: unknown = await call('storage.listKeys', [{ prefix: `__file:${normalizedPrefix}` }])
            if (Array.isArray(keys)) {
              for (const key of keys) {
                if (typeof key !== 'string' || !key.startsWith('__file:')) continue
                const rel = key.slice('__file:'.length)
                if (rel) out.add(rel)
              }
            }
          } catch {
            // Legacy KV lookup is best-effort.
          }
        }
        return [...out].sort()
      },
      async remove(relPath: string): Promise<{ ok: boolean }> {
        const normalized = normalizeRelativePath(relPath)
        await removeCurrent(normalized)
        await removeLegacyDiskFile(normalized)
        if (typeof send === 'function') {
          await call('storage.delete', [`__file:${normalized}`]).catch(() => {})
        }
        return { ok: true }
      }
    }
  }
}
