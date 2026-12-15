import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const readRepoFile = (relativePath: string) =>
  readFileSync(resolve(__dirname, '..', relativePath), 'utf8')

describe('SKILL.md vs manifest', () => {
  it('documents every generate toolId from the manifest', () => {
    const manifest = JSON.parse(readRepoFile('manifest.json')) as {
      tools?: Array<{
        name?: string
        uiOnly?: boolean
        parameters?: { properties?: { toolId?: { enum?: string[] } } }
      }>
    }
    const skill = readRepoFile('SKILL.md')

    const generateTool = (manifest.tools ?? []).find((tool) => tool.name === 'docs_artifact_generate')
    const toolIds = generateTool?.parameters?.properties?.toolId?.enum ?? []
    expect(toolIds.length).toBeGreaterThan(0)
    for (const toolId of toolIds) {
      expect(skill, `SKILL.md should document toolId "${toolId}"`).toContain(toolId)
    }
  })

  it('documents every chat-facing tool name from the manifest', () => {
    const manifest = JSON.parse(readRepoFile('manifest.json')) as {
      tools?: Array<{ name?: string; uiOnly?: boolean }>
    }
    const skill = readRepoFile('SKILL.md')

    const chatFacingTools = (manifest.tools ?? []).filter((tool) => tool.name && !tool.uiOnly)
    expect(chatFacingTools.length).toBeGreaterThan(0)
    for (const tool of chatFacingTools) {
      expect(skill, `SKILL.md should mention tool "${tool.name}"`).toContain(tool.name)
    }
  })
})
