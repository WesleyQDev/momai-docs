import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createIpcDocsStorage } from '../storage-ipc'

const tempDirs: string[] = []

function makeTempDir(prefix = 'momai-docs-storage-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best-effort test cleanup.
    }
  }
})

describe('storage-ipc session files', () => {
  it('stores session files under <storageDir>/session-files and supports read/list/remove', async () => {
    const storageDir = makeTempDir()
    const store = createIpcDocsStorage({ storageDir })

    await store.sessionFiles.write('custom-templates/tpl-1.txt', 'hello world')
    const diskPath = path.join(storageDir, 'session-files', 'custom-templates', 'tpl-1.txt')
    expect(fs.existsSync(diskPath)).toBe(true)
    expect(fs.existsSync(path.join(storageDir, 'files'))).toBe(false)

    const read = await store.sessionFiles.read('custom-templates/tpl-1.txt')
    expect(read.text).toBe('hello world')
    expect(Buffer.from(read.bytes).toString('utf8')).toBe('hello world')
    expect(await store.sessionFiles.list('custom-templates/')).toEqual(['custom-templates/tpl-1.txt'])

    await store.sessionFiles.remove('custom-templates/tpl-1.txt')
    expect(await store.sessionFiles.list()).toEqual([])
    await expect(store.sessionFiles.read('custom-templates/tpl-1.txt')).rejects.toMatchObject({
      code: 'not_found'
    })
  })

  it('fails clearly and fast when MOMAI_EXTENSION_STORAGE_DIR is unavailable', async () => {
    const store = createIpcDocsStorage({})
    await expect(store.sessionFiles.write('a.txt', 'x')).rejects.toMatchObject({
      code: 'storage_dir_unavailable'
    })
    await expect(store.sessionFiles.read('a.txt')).rejects.toMatchObject({
      code: 'storage_dir_unavailable'
    })
    await expect(store.sessionFiles.list()).rejects.toMatchObject({
      code: 'storage_dir_unavailable'
    })
  })

  it('fails fast when storage IPC has no send channel', async () => {
    const store = createIpcDocsStorage({ timeoutMs: 5000 })
    const started = Date.now()
    await expect(store.storage.get('preferred_locale')).rejects.toMatchObject({
      code: 'ipc_unavailable'
    })
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('rejects traversal, absolute paths, and empty segments', async () => {
    const storageDir = makeTempDir()
    const store = createIpcDocsStorage({ storageDir })

    for (const badPath of ['../escape.txt', 'a/../../escape.txt', '/abs.txt', 'C:/abs.txt', 'a//b.txt', 'a/./b.txt', '']) {
      await expect(store.sessionFiles.write(badPath, 'x')).rejects.toMatchObject({
        code: 'invalid_path'
      })
    }
    expect(fs.existsSync(path.join(storageDir, 'escape.txt'))).toBe(false)
  })

  it('blocks symlink escapes using realpath containment', async () => {
    const storageDir = makeTempDir()
    const outsideDir = makeTempDir('momai-docs-outside-')
    const sessionRoot = path.join(storageDir, 'session-files')
    await fsp.mkdir(sessionRoot, { recursive: true })
    const linkPath = path.join(sessionRoot, 'link')
    try {
      await fsp.symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (err: any) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') return
      throw err
    }

    const store = createIpcDocsStorage({ storageDir })
    await expect(store.sessionFiles.write('link/evil.txt', 'x')).rejects.toMatchObject({
      code: 'invalid_path'
    })
    expect(fs.existsSync(path.join(outsideDir, 'evil.txt'))).toBe(false)

    await fsp.writeFile(path.join(outsideDir, 'secret.txt'), 'secret')
    await expect(store.sessionFiles.read('link/secret.txt')).rejects.toMatchObject({
      code: 'invalid_path'
    })
  })

  it('migrates legacy <storageDir>/files entries into session-files on read/list', async () => {
    const storageDir = makeTempDir()
    const legacyPath = path.join(storageDir, 'files', 'legacy', 'old.txt')
    await fsp.mkdir(path.dirname(legacyPath), { recursive: true })
    await fsp.writeFile(legacyPath, 'legacy-content')

    const store = createIpcDocsStorage({ storageDir })
    const read = await store.sessionFiles.read('legacy/old.txt')
    expect(read.text).toBe('legacy-content')
    expect(fs.existsSync(path.join(storageDir, 'session-files', 'legacy', 'old.txt'))).toBe(true)
    expect(fs.existsSync(legacyPath)).toBe(false)

    const legacyListPath = path.join(storageDir, 'files', 'legacy', 'second.txt')
    await fsp.writeFile(legacyListPath, 'second')
    expect(await store.sessionFiles.list('legacy/')).toEqual(['legacy/old.txt', 'legacy/second.txt'])
    expect(fs.existsSync(path.join(storageDir, 'session-files', 'legacy', 'second.txt'))).toBe(true)
  })

  it('migrates legacy KV __file: entries on read and removes the old key', async () => {
    const storageDir = makeTempDir()
    const kv = new Map<string, any>()
    kv.set('__file:legacy/kv.txt', Buffer.from('from-kv', 'utf8').toString('base64'))

    let responder: ((msg: any) => void) | null = null
    const store = createIpcDocsStorage({
      storageDir,
      timeoutMs: 500,
      onResponse: (fn) => {
        responder = fn
      },
      send: (raw: any) => {
        const msg = raw as any
        if (msg?.type !== 'storage-request') return true
        const [area, action] = String(msg.method || '').split('.')
        const args = Array.isArray(msg.args) ? msg.args : []
        const reply = (result: any) => {
          responder?.({ type: 'storage-response', requestId: msg.requestId, result })
        }
        if (area === 'storage' && action === 'get') {
          reply({ ok: true, value: kv.has(args[0]) ? kv.get(args[0]) : null })
        } else if (area === 'storage' && action === 'delete') {
          kv.delete(args[0])
          reply({ ok: true, value: undefined })
        } else if (area === 'storage' && action === 'listKeys') {
          const prefix = args[0]?.prefix || ''
          reply({ ok: true, value: [...kv.keys()].filter((k) => k.startsWith(prefix)) })
        } else {
          reply({ ok: false, error: `unsupported ${msg.method}` })
        }
        return true
      }
    })

    const read = await store.sessionFiles.read('legacy/kv.txt')
    expect(read.text).toBe('from-kv')
    expect(kv.has('__file:legacy/kv.txt')).toBe(false)
    expect(fs.existsSync(path.join(storageDir, 'session-files', 'legacy', 'kv.txt'))).toBe(true)

    kv.set('__file:legacy/list.txt', Buffer.from('listed', 'utf8').toString('base64'))
    const listed = await store.sessionFiles.list('legacy/')
    expect(listed).toContain('legacy/kv.txt')
    expect(listed).toContain('legacy/list.txt')
  })
})
