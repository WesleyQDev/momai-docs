import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEMO_CHAT_MAX_CHARS, DEMO_GENERATE_MAX_CHARS } from '../demo/demo-chat-guard'

function readJson(relPath: string): any {
  return JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8'))
}

function readText(relPath: string): string {
  return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8')
}

function runtimeCases(source: string): Set<string> {
  return new Set([...source.matchAll(/case\s+'([^']+)'/g)].map((match) => match[1]))
}

function expectToolSchemas(manifest: any) {
  const names = new Set<string>()
  for (const tool of manifest.tools) {
    expect(tool.name).toMatch(/^[a-z][a-z0-9_]{1,63}$/)
    expect(names.has(tool.name), `duplicate tool ${tool.name}`).toBe(false)
    names.add(tool.name)
    expect(typeof tool.description).toBe('string')
    expect(tool.description.length).toBeGreaterThan(0)
    expect(tool.permission).toBeDefined()
    expect(tool.parameters?.type).toBe('object')
    expect(typeof tool.parameters?.properties).toBe('object')
    for (const [propName, prop] of Object.entries<any>(tool.parameters.properties)) {
      expect(['string', 'number', 'integer', 'boolean', 'array', 'object'], `${tool.name}.${propName}`).toContain(prop.type)
      if (prop.type === 'array') expect(prop.items, `${tool.name}.${propName} items`).toBeDefined()
    }
    for (const req of tool.parameters.required || []) {
      expect(Object.prototype.hasOwnProperty.call(tool.parameters.properties, req), `${tool.name} required ${req}`).toBe(true)
    }
  }
}

describe('main manifest contract', () => {
  const manifest = readJson('manifest.json')
  const runtimeSource = readText('runtime.ts')
  const toolsByName = new Map<string, any>(manifest.tools.map((tool: any) => [tool.name, tool]))

  it('keeps versions and routes/tools/runtime handlers aligned', () => {
    expect(manifest.id).toBe('momai-docs')
    expect(manifest.version).toBe('1.2.0')
    expectToolSchemas(manifest)

    const handlers = runtimeCases(runtimeSource)
    for (const tool of manifest.tools) {
      expect(handlers.has(tool.name), `runtime missing handler for ${tool.name}`).toBe(true)
    }
    for (const route of manifest.routes) {
      expect(toolsByName.has(route.tool), `route ${route.method} ${route.path} references undeclared tool ${route.tool}`).toBe(true)
      expect(handlers.has(route.tool), `route tool ${route.tool} has no runtime handler`).toBe(true)
    }
  })

  it('keeps GET /artifacts read compatibility and adds POST /artifacts mutations', () => {
    const artifactRoutes = manifest.routes.filter((route: any) => route.path === '/artifacts')
    expect(artifactRoutes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'GET', tool: 'docs_route_artifacts' }),
        expect.objectContaining({ method: 'POST', tool: 'docs_route_artifacts' })
      ])
    )
    const routeTool = toolsByName.get('docs_route_artifacts')
    expect(routeTool.uiOnly).toBe(true)
    expect(routeTool.parameters.properties.action.enum).toEqual(expect.arrayContaining(['rename', 'delete']))
    expect(routeTool.parameters.properties.artifactId.type).toBe('string')
  })

  it('declares every runtime-accepted field and compatibility alias', () => {
    const projectManage = toolsByName.get('docs_project_manage')
    expect(projectManage.parameters.properties.action.enum).toContain('delete_many')
    expect(projectManage.parameters.properties.projectIds.type).toBe('array')
    expect(projectManage.parameters.properties.projectIds.items.type).toBe('string')

    const sourceAdd = toolsByName.get('docs_source_add')
    expect(sourceAdd.parameters.properties.kind.enum).not.toContain('sync')
    expect(sourceAdd.parameters.properties.action.enum).toContain('delete')

    const sourceDiscover = toolsByName.get('docs_source_discover')
    expect(sourceDiscover.parameters.properties.action.enum).toContain('search_media')

    const generate = toolsByName.get('docs_artifact_generate')
    for (const field of ['asyncJob', 'async', 'requestId', 'cancelRequestId', '__jobId']) {
      expect(generate.parameters.properties[field], `generate missing ${field}`).toBeDefined()
    }
    expect(generate.parameters.properties.asyncJob.type).toBe('boolean')
    expect(generate.parameters.properties.async.type).toBe('boolean')

    const refine = toolsByName.get('docs_artifact_refine')
    expect(refine.parameters.properties.targetSizeHint.type).toBe('string')

    const exporter = toolsByName.get('docs_artifact_export')
    expect(exporter.parameters.properties.open.type).toBe('boolean')

    const templates = toolsByName.get('docs_templates_list')
    expect(templates.parameters.properties.templateId.type).toBe('string')
    expect(templates.parameters.properties.action.enum).toContain('render_preview')
  })

  it('gives every uiOnly route tool a real schema and permission allow', () => {
    const uiOnly = manifest.tools.filter((tool: any) => tool.uiOnly === true)
    expect(uiOnly.length).toBeGreaterThan(0)
    for (const tool of uiOnly) {
      expect(tool.permission, `${tool.name} permission`).toBe('allow')
      expect(Object.keys(tool.parameters.properties).length, `${tool.name} needs a real schema`).toBeGreaterThan(0)
    }
  })

  it('describes storage accurately without promising an unimplemented task queue', () => {
    const description = String(manifest.storage.description)
    expect(description).not.toMatch(/task queue/i)
    expect(description).toMatch(/90 days/i)
    expect(manifest.storage.locations).toEqual(['extension.db', 'session-files/*'])
    expect(manifest.storage.sessionFiles).toBe(true)
  })

  it('keeps locale descriptions and tags at parity across all six locales', () => {
    const locales = Object.keys(manifest.locales)
    expect(locales.sort()).toEqual(['de', 'en-US', 'es', 'fr', 'it', 'pt-BR'])
    for (const locale of locales) {
      const entry = manifest.locales[locale]
      expect(entry.description, `${locale} description`).toContain('ABNT')
      expect(entry.tags.length, `${locale} tag count`).toBe(manifest.tags.length)
      expect(new Set(entry.tags).size, `${locale} duplicate tags`).toBe(entry.tags.length)
      for (const tag of entry.tags) expect(typeof tag).toBe('string')
    }
    expect(manifest.locales.es.description).toContain('membrete')
    expect(manifest.locales.fr.description).toMatch(/en-têtes/)
    expect(manifest.locales.de.description).toContain('Briefköpfen')
    expect(manifest.locales.it.description).toContain('carte intestate')
    expect(manifest.locales['pt-BR'].description).toContain('folhas timbradas')
    expect(manifest.locales['en-US'].description).toContain('letterhead fills')
  })
})

describe('demo manifest contract', () => {
  const manifest = readJson('demo/manifest.json')
  const runtimeSource = readText('demo/runtime.ts')
  const toolsByName = new Map<string, any>(manifest.tools.map((tool: any) => [tool.name, tool]))
  const expectedTools = [
    'docs_route_projects',
    'docs_project_manage',
    'docs_templates_list',
    'docs_artifact_generate',
    'docs_route_artifacts',
    'docs_artifact_export',
    'docs_demo_chat'
  ]

  it('declares the expected uiOnly tool allowlist with real schemas', () => {
    expect(manifest.id).toBe('momai-docs-demo')
    expect(manifest.demoOf).toBe('momai-docs')
    expect(manifest.version).toBe('1.1.0')
    expectToolSchemas(manifest)
    expect(manifest.tools.map((tool: any) => tool.name).sort()).toEqual([...expectedTools].sort())
    for (const tool of manifest.tools) {
      expect(tool.uiOnly, `${tool.name} uiOnly`).toBe(true)
      expect(tool.permission, `${tool.name} permission`).toBe('allow')
      expect(Object.keys(tool.parameters.properties).length).toBeGreaterThan(0)
    }
  })

  it('keeps routes, declared tools, and runtime handlers aligned', () => {
    const handlers = runtimeCases(runtimeSource)
    const routeTools = new Set(manifest.routes.map((route: any) => route.tool))
    for (const toolName of routeTools) {
      expect(toolsByName.has(toolName as string), `route tool ${String(toolName)} undeclared`).toBe(true)
      expect(handlers.has(toolName as string), `route tool ${String(toolName)} missing handler`).toBe(true)
    }
    for (const tool of manifest.tools) {
      expect(handlers.has(tool.name), `demo runtime missing handler for ${tool.name}`).toBe(true)
    }
    expect(manifest.routes.some((route: any) => route.path === '/generate' && route.method === 'POST')).toBe(true)
  })

  it('keeps abuse caps aligned with runtime constants and storage declaration accurate', () => {
    const generate = toolsByName.get('docs_artifact_generate')
    expect(generate.parameters.properties.instructions.maxLength).toBe(DEMO_GENERATE_MAX_CHARS)
    const chat = toolsByName.get('docs_demo_chat')
    expect(chat.parameters.properties.message.maxLength).toBe(DEMO_CHAT_MAX_CHARS)
    expect(manifest.storage.locations).toEqual(['extension.db'])
    expect(String(manifest.storage.description)).not.toMatch(/task queue/i)
  })
})
