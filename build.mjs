import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const watch = process.argv.includes('--watch')

// React dual declaration: react/react-dom are devDependencies (local
// typecheck/tests) and peerDependencies (the host provides them at
// runtime), so they stay external here alongside momai:sdk and are
// never bundled into the UI output.
const uiConfig = {
  absWorkingDir: __dirname,
  entryPoints: [
    'src/page.tsx',
    'src/widget-studio.tsx'
  ],
  bundle: true,
  minify: true,
  treeShaking: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outdir: 'dist',
  loader: {
    '.jpg': 'dataurl',
    '.jpeg': 'dataurl',
    '.png': 'dataurl',
    '.webp': 'dataurl'
  },
  external: ['momai:sdk', 'react', 'react-dom', 'react/jsx-runtime']
}

const workerConfig = {
  absWorkingDir: __dirname,
  entryPoints: ['runtime.ts'],
  bundle: true,
  minify: true,
  treeShaking: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: 'dist/runtime.js',
  // Bundle pure JS/TS dependencies so the packaged zip does not carry a massive
  // node_modules tree (docx/pdf-lib/zod/pptxgenjs). Keep @resvg/resvg-wasm
  // external so its .wasm binary resolves cleanly at runtime.
  external: ['@resvg/resvg-wasm']
}

if (watch) {
  const [uiCtx, workerCtx] = await Promise.all([
    esbuild.context(uiConfig),
    esbuild.context(workerConfig)
  ])
  await Promise.all([uiCtx.watch(), workerCtx.watch()])
  console.log('[momai-docs] watching UI & worker...')
} else {
  await Promise.all([esbuild.build(uiConfig), esbuild.build(workerConfig)])
  console.log('[momai-docs] built dist/page.js, dist/widget-studio.js, dist/runtime.js')
}
