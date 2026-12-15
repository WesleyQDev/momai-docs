import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    // Golden renders (DOCX/PDF/PPTX via headless Chromium) and the MP4
    // ffmpeg tests routinely exceed Vitest's 5s default under parallel
    // load; they pass comfortably at 90s (TD-16).
    testTimeout: 90_000,
    hookTimeout: 90_000,
    // Forks pool (the Vitest 3 default) kept explicitly: tests spawn
    // child processes (ffmpeg/Chromium) and write shared temp dirs.
    pool: 'forks',
    poolOptions: {
      forks: {
        maxForks: 4
      }
    }
  }
})
