# MomAI Docs: Technical Debt Audit

- **Extension:** `C:\Users\wesle\dev\00 - Momai Extensions\momai-docs` (`momai-docs` v1.2.0; demo `momai-docs-demo` v1.1.0)
- **Repository:** `WesleyQDev/momai-docs` (base commit `47cf844`, branch `main`)
- **Date:** 2026-12-15
- **Scope:** Full static/behavioral audit of the extension, its demo and its repository hygiene.
- **Baseline at audit start (observed):**
  - `pnpm typecheck`: PASS.
  - `pnpm test`: FAIL (1 pre-existing failure in `test/demo-runtime.test.ts:15` caused by uncommitted `demo/manifest.json` changes; under load, golden tests also timed out at the default 5s/30s limits).
  - Working tree was dirty before the audit: `manifest.json` and `demo/manifest.json` (preserved in a checkpoint commit before starting fix threads).
- **Method:** 4 read-only audit subagents (Muse Ember 1.1 default), each covering one area, followed by deduplication and cross-referencing by the main agent:
  - **A:** platform, runtime, IPC, security boundary, manifest/storage/routes, packaging/build, demo (22 raw findings: A1-A22).
  - **B:** all `src/core/**` engines, RAG, LLM, templates, QA, media (32 raw findings: B01-B32).
  - **C:** UI/frontend (`src/page.tsx`, widget, shared components, CSS, hooks) (30 raw findings: C1-C30).
  - **D:** tests, docs, i18n, licenses, dependencies, repo hygiene (14 raw findings: D1-D14).
- **Raw findings:** 98 total; **consolidated entries:** 83 IDs (TD-01 to TD-83; TD-65 and TD-68 are cross-reference placeholders, leaving 81 active findings), duplicates merged with raw-ID cross-references below.

> Decision key: **complex** = needs design/decision or non-trivial reasoning; **simple** = bounded/mechanical. Thread assignment: **T1-T5** use main agent `opencode-go/deepseek-v4.1-flash` (`variant: high`); **T6-T7** use main agent `opencode-go/muse-ember-1.1-free` (`variant: max`). Subagents inside threads keep the default Muse Ember 1.1. Items not assigned to a thread are explicitly listed in the backlog with the reason (decision/architecture/large refactor).

---

## 1. Executive summary

| Severity | Count | Highlights |
| --- | ---: | --- |
| P0 critical | 2 | SSRF policy bypass; stored XSS / CSS injection via unescaped brand tokens and SVG previews |
| P1 high | 23 | Storage split-brain, manifest/runtime drift, unbounded inputs/zip bombs, bundle import data loss, source-grounding/citation lies, monolithic core/UI, broken demo contract, red test suite, license gaps, a11y/portal violations |
| P2 medium | 39 | Queue/cancellation/lifecycle bugs, dead/duplicate code, packaging/bundle size, error handling, missing test coverage, stale UI closures/races |
| P3 low | 17 | i18n/docs drift, duplicated utilities, hardcoded limits/colors, unused dependencies, preview performance |
| **Total active** | **81** | 83 tracked IDs including 2 placeholders |

**Most important risks:**
1. **Untrusted inputs reach unsafe sinks:** source URLs, shared bundles, templates and brand kits are not validated at the trust boundary (TD-01, TD-02, TD-05, TD-12, TD-13, TD-47, TD-48).
2. **Grounding/data integrity promises are broken silently:** `sources_only` is downgraded, citations can be invented, bundle import discards content, delete leaks files/rows (TD-08, TD-11, TD-14, TD-15).
3. **The extension is hard to evolve safely:** 5k-line UI monolith, 2.3k-line engine, all-`any` SDK shim, red-by-default suite, no CI/lint, manifest/runtime/UI contract drift (TD-04, TD-16, TD-18, TD-29, TD-33, TD-36).
4. **Demo and main worker/demo logic diverge:** duplicate bootstraps, different IPC protocols, demo tools contract currently contradicts its test (TD-06, TD-07, TD-67).

**Host-contract notes verified in the MomAI monorepo:**
- `uiOnly: true` is a supported host mechanism: internal UI tools stay in `manifest.tools` for approval/route dispatch but are hidden from model/automation catalogs (`docs/extensions/tools.md:98,169-175`, `manifest.md:87-90`). Therefore the demo fix is to keep `uiOnly` tools and update the test to assert the allowlist/uiOnly invariant, not to empty `tools`.
- Worker storage dir is host-injected via `MOMAI_EXTENSION_STORAGE_DIR`; host upgrade preserves `extension.db*` and `session-files` inside the package/worker storage (`docs/extensions/storage.md:36-45`, `apps/server/src/domain/extensions/worker-env.ts:128`). The extension's internal `files/`/KV `__file:` fallback is the drift (TD-03).
- `MOMAI_SESSION_TOKEN` is now a scoped extension credential (legacy alias), not the host token (`worker-env.ts:118-123`), lowering but not eliminating the URL/token handling risk (TD-26).

---

## 2. Consolidated findings

### P0: Critical

#### TD-01 - SSRF policy is bypassable (redirects, DNS, non-canonical IPs, missing ranges)
- **Raw refs:** A1, B02
- **Severity:** P0 · **Category:** security · **Complexity:** complex · **Scope:** L · **Decision:** yes (LAN support policy)
- **Files:** `src/core/rag/source-ingestor.ts:14-26,388-424`; `src/core/media/wikimedia-image.ts:19,46`; `src/core/rag/source-discovery.ts:70-91`
- **Evidence:** `isSafePublicUrl` only prefix-matches a short list; misses `169.254.0.0/16`, `100.64.0.0/10`, decimal/octal/hex IPv4, mapped IPv6, trailing-dot hosts; no DNS resolution; all `fetch()` calls follow redirects with no re-validation. Body reads are unbounded before slicing (`:397,412`). Wikimedia downloads trust API-returned URLs with no host allowlist. Discovery returns unvalidated URLs.
- **Impact:** Worker running on user's machine can be steered to loopback/LAN/metadata services; internal responses become trusted RAG context and can stage prompt injection.
- **Fix:** Resolve DNS and reject private/link-local/reserved results; normalize/reject non-canonical numeric hosts; use `redirect: 'manual'` and revalidate every hop; stream/abort at a byte cap; allowlist Wikimedia hosts; run discovery suggestions through the same policy; decide explicitly whether LAN URLs are supported.
- **Tests:** none today; add unit tests for redirect/DNS/IP encodings/ranges.

#### TD-02 - Stored XSS / CSS injection via unescaped design tokens in SVG previews and HTML-to-PDF
- **Raw refs:** A2, B01, C1
- **Severity:** P0 · **Category:** security · **Complexity:** complex · **Scope:** M · **Decision:** yes (token contract; sanitizer/rendering strategy)
- **Files:** `runtime.ts:556-558`, `src/core/templates/brand-kit.ts:44-52`, `src/core/templates/template-registry.ts:499-512`, `src/core/studio-orchestrator.ts:1328-1343`, `src/core/engines/html-pdf-engine.ts:68-82,126-143,513-540,688,710-727`, `docx-pdf-engine.ts:1192-1236`, `pptx-engine.ts:237-259,808`, `video-engine.ts:237-258`, `study-data-engines.ts:244-321`, `src/ui/shared/template-preview-svg.ts:28-108,156-166,718`, `src/page.tsx:2352,3334-3336`, `src/ui/shared/StyleCarouselSelector.tsx:207-210`, `src/ui/shared/TemplatePreviewModal.tsx:149,181`
- **Evidence:** Brand-kit `primaryColor/secondaryColor/accentColor/headingFont` are saved/imported verbatim and interpolated raw into `<style>` CSS and SVG attributes (`fill="${tokens.primary}"`). HTML-to-PDF renders with Chromium `--no-sandbox`. `sanitizeSvgMarkup` exists (`source-ingestor.ts:36-42`) but is never used. UI previews are injected with `dangerouslySetInnerHTML`; persisted `previewSvgs` are rendered unsanitized. PPTX `<image href="${slideImg}">` is also raw with a prefix-only data-URL check.
- **Impact:** A crafted shared bundle/brand kit/template can execute script in the extension renderer (SDK bridge access) or unsandboxed Chromium during PDF generation.
- **Fix:** Strict boundary validation for colors (hex/named allowlist) and fonts; escape every token at CSS/SVG/XML/attribute sinks; anchor and charset-check data URLs; sanitize/validate SVG before `dangerouslySetInnerHTML` (or render via `<img data:image/svg+xml>` where scripting cannot run); test malicious values are rejected/escaped.

---

### P1: High

#### TD-03 - Storage split-brain: host collections vs direct-fs `files/` vs KV `__file:` fallback
- **Raw refs:** A3 · **Severity:** P1 · **Complexity:** complex · **Decision:** yes (storage contract) · **Scope:** L
- **Files:** `storage-ipc.ts:106-176`, `runtime.ts:29`, `demo/runtime.ts:29`, `manifest.json:124-128`
- **Evidence:** Manifest declares `locations: ["extension.db", "session-files/*"]` and `sessionFiles: true`, but `createIpcDocsStorage` writes directly to `<storageDir>/files` via `node:fs` and falls back to KV keys `__file:<path>` when `storageDir` is empty. `resolveSafe` only string-checks `..` (no `realpath`, symlink escape possible). KV keys used (`preferred_locale`, `custom_templates`, `onboarding_sample_seeded`, `__file:*`) are undocumented in manifest storage description.
- **Impact:** Data can live in a cwd-relative folder or split across backends; host backup/cleanup/migration expecting `session-files/*` misses it; privacy declaration incomplete.
- **Fix:** Use one documented host-backed location under `MOMAI_EXTENSION_STORAGE_DIR` (fail fast if unset), realpath-based containment, remove/declare KV fallback and keys; document actual storage layout in manifest.

#### TD-04 - Manifest tool schemas drifted from runtime and UI contract
- **Raw refs:** A4, C19 · **Severity:** P1 · **Complexity:** complex · **Decision:** no for alignment (expand-then-contract) · **Scope:** M
- **Files:** `manifest.json:203-433`, `runtime.ts:108-585`, `src/page.tsx:924-933,1002,1127,1230-1235,1516,4196-4216`, `demo/manifest.json:88-159`
- **Evidence:** `asyncJob` declared vs `async` used by runtime/UI; undocumented `requestId`, `__jobId`, `cancelRequestId`, `delete_many`, `projectIds`, `action: 'delete'`, `action: 'search_media'`, `targetSizeHint`, `open`; `kind: 'sync'` declared but unimplemented; template preview triggered by mere presence of `templateId` overriding `action: 'list'`; all `uiOnly` route tools declare empty `parameters: {}` despite reading args; response envelope checks alternate between `res.ok` and `res.data.ok`.
- **Impact:** Chat/LLM callers following manifest get sync instead of async, unsupported kinds, or blocked UI flows under stricter host validation.
- **Fix:** Align schemas to real accepted fields (compat aliases first, e.g. accept both `async`/`asyncJob`), give `uiOnly` tools real schemas, remove/implement `sync`, make `templateId` preview respect explicit `action`, centralize response unwrapping in UI, add manifest/runtime contract test.

#### TD-05 - No input validation or size limits at worker boundary (base64, zip bombs, downloads)
- **Raw refs:** A5, B03 (plus C29 client side = TD-78) · **Severity:** P1 · **Complexity:** complex · **Decision:** per-format limits · **Scope:** L
- **Files:** `runtime.ts:108-113,275-291,412-414,542-544`, `src/core/rag/source-ingestor.ts:115,188,238,397,412,445,493-500`, `src/core/engines/letterhead-engine.ts:62,104`, `src/core/templates/brand-kit.ts:257`, `src/core/templates/custom-template-importer.ts:24,143-144`, `src/core/studio-orchestrator.ts:1320-1330`, `src/core/media/wikimedia-image.ts:32-51`, `demo/runtime.ts:144-158`
- **Evidence:** `execute()` accepts `Record<string, any>` with zero zod validation (zod dependency unused there); base64 payloads decoded unbounded; every ZIP parser uses `fflate.unzipSync` with no entry count/inflated size caps; HTTP reads unbounded before trimming; `args.options/history/slots/brandKit` unchecked; demo generation instructions uncapped.
- **Impact:** Malicious/oversized files or URLs can OOM/hang worker (zip bomb, memory exhaustion).
- **Fix:** Per-tool zod schemas + explicit unknown action/kind errors; bounded unzip helper (compressed/entries/inflated/per-entry caps) used by all parsers; streamed fetch with byte cap; base64 decoded-size caps before decode; demo input length cap.

#### TD-06 - Demo tool contract contradicts its test (suite red): decide `uiOnly` invariant
- **Raw refs:** A6, D3 · **Severity:** P1 · **Complexity:** simple after decision (complex-gated) · **Decision:** resolved by host docs (`uiOnly` supported) · **Scope:** S
- **Files:** `demo/manifest.json:88-159`, `test/demo-runtime.test.ts:10-16`, `manifest.json:203-433`
- **Evidence:** Test asserts `manifest.tools === []` ("zero tools to main chat"), while working tree declares 7 `uiOnly` tools. Host docs confirm `uiOnly` tools are hidden from model/automation catalogs and remain callable by UI routes. Test is stale; working-tree declarations are the intended contract. No main-manifest contract test exists.
- **Impact:** Red suite obscures real failures; demo/main tool surface lacks guard against accidental non-uiOnly model tools.
- **Fix:** Keep `uiOnly` declarations; update test to assert every demo tool is `uiOnly: true` + expected allowlist; add equivalent contract test for main manifest (routes ↔ tools ↔ runtime handlers).

#### TD-07 - Main and demo workers implement divergent IPC protocols; main has import side effects
- **Raw refs:** A7, A18 (bootstrap part) · **Severity:** P1 · **Complexity:** complex · **Decision:** verify current host protocol · **Scope:** M
- **Files:** `runtime.ts:17-41,588-620`, `demo/runtime.ts:17-34,285-335`, `storage-ipc.ts:29-41,53`
- **Evidence:** Demo accepts extra `storage_response` and `tool_call`/`tool_result` branches and exports `run()`; shared `storage-ipc.ts` only emits `storage-request`/recognizes `storage-response`, so branches are dead speculation. Main worker binds `process.on('message')`, heartbeat and sends `ready` at import time (demo guards behind `VITEST`). `safeSend` swallows errors; storage timeout 30s causes repeated stalls.
- **Impact:** Protocol uncertainty; main runtime cannot be imported/tested without side effects; duplicate handlers if imported.
- **Fix:** Extract shared worker bootstrap module (message pump, heartbeat, ready, storage routing) used by both; keep only verified protocol shapes; guard bootstrap to run only as actual worker entry; fast-fail storage when IPC unavailable.

#### TD-08 - Project bundle import silently drops sources, artifacts and chunks; stale `brandKitId`; unvalidated input
- **Raw refs:** A8, B08 · **Severity:** P1 · **Complexity:** complex · **Decision:** bundle schema/versioning · **Scope:** L
- **Files:** `src/core/studio-orchestrator.ts:1313-1345`
- **Evidence:** Export includes `{project,sources,artifacts,brandKit}`; import only persists project + brandKit, ignoring sources/artifacts; chunks never exported; imported project keeps old `brandKitId` while new kit gets new id; schema string never checked; JSON cast unchecked.
- **Impact:** Backup/import silently loses project content (data loss) while returning success.
- **Fix:** Versioned bundle schema; validate with zod; remap project/source/artifact/chunk ids; restore sources/artifacts/chunks and brand kit reference; reject unknown schema; round-trip test.

#### TD-09 - Chunk retention caps mismatch: orphan chunks and truncated retrieval/deletion
- **Raw refs:** B09 · **Severity:** P1 · **Complexity:** simple · **Decision:** no · **Scope:** M
- **Files:** `src/core/rag/source-ingestor.ts:11,335,363`, `src/core/rag/rag-engine.ts:122-132,161-164`, `src/core/studio-orchestrator.ts:185-200`
- **Evidence:** Ingest allows 600 chunks/source; `removeSourceChunks` lists only `limit: 500` (orphans 501-600); `retrieve` loads `limit: 1000` chunks project-wide (silent truncation); `chunkSections` slices 600 silently while `totalChars` claims full text; `deleteProject` caps sources/artifacts at 200.
- **Impact:** Storage leaks, wrong counts, retrieval blind spots on large projects.
- **Fix:** Paginate delete/list loops; page retrieval or query by active source ids; surface `truncated` metadata; remove silent slicing.

#### TD-10 - PDF rendered three times; 1,100-line manual pdf-lib engine built and discarded; preview != final PDF
- **Raw refs:** B10 · **Severity:** P1 · **Complexity:** complex · **Decision:** single source of truth · **Scope:** L
- **Files:** `src/core/engines/docx-pdf-engine.ts:1104-2195,2197-2232`, `src/core/engines/html-pdf-engine.ts:163-219,221-1690`
- **Evidence:** `renderDocxAndPdf` builds DOCX + full manual pdf-lib PDF (never `.save()`d) + final Chromium HTML→PDF; manual PDF only feeds `svgPages` previews/QA, so previews and delivered PDF paginate differently. TOC computed twice.
- **Impact:** Slow generation, duplicated layout maintenance, misleading previews.
- **Fix:** Pick one rendering source of truth (Chromium or pdf-lib) for both preview and final; delete discarded engine; keep shared block IR.

#### TD-11 - Storage lifecycle leaks: delete leaves files/versions/brand kits; dangling image refs; ingest side effects before dedup; unbounded TTS cache
- **Raw refs:** B11 · **Severity:** P1 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/core/studio-orchestrator.ts:123-149,185-200,216-256`, `src/core/rag/source-ingestor.ts:156-176,214-234,464-476`, `src/core/engines/podcast-engine.ts:238-263`
- **Evidence:** `deleteProject` removes only project/source/artifact rows; no `sessionFiles.remove` in core; no versions/brand kits/source image/export cleanup. Image refs pushed even when write failed (`.catch(() => {})`). `addSource` ingests before hash dedup (wastes OCR/LLM + leaks files). Onboarding flag set before sample seeding succeeds. TTS cache stores base64 audio unbounded per turn.
- **Impact:** Unbounded storage growth, broken images, wasted paid calls, permanently broken onboarding after transient failure.
- **Fix:** Cascade delete files/versions/brand kits/chunks; push refs only on successful write; cheap hash dedup before side effects; set onboarding flag after success; bound/TTL TTS cache (or use sessionFiles + capped index).

#### TD-12 - Prompt injection via unescaped metadata attributes in `<source_data>` wrapper
- **Raw refs:** B05 · **Severity:** P1 · **Complexity:** complex (security fix straightforward but grounding-critical) · **Decision:** no · **Scope:** M
- **Files:** `src/core/rag/rag-engine.ts:58-61`; producers `source-ingestor.ts`; consumers `studio-orchestrator.ts:408-410,600-608`, `src/core/llm/prompts/v1/index.ts:32-34,90`
- **Evidence:** Only closing `</source_data>` inside body text is escaped; header attributes `id/title/locator/section` are raw interpolated; titles/sections come from untrusted files/URLs; spoofed opening tags/newlines break framing.
- **Impact:** Prompt injection via document/URL titles/headings; the existing mitigation gives false confidence.
- **Fix:** XML/attribute-escape metadata (quotes, `<`, `>`, newlines), strip/encode both opening/closing source tags in body text, cap header lengths; add attribute-injection tests.

#### TD-13 - Path traversal via unsanitized `fileName` in custom-template storage path
- **Raw refs:** B04 · **Severity:** P1 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `src/core/templates/custom-template-importer.ts:142-144`; related `src/core/rag/source-ingestor.ts:466`
- **Evidence:** `relPath = 'custom-templates/${id}-${opts.fileName}'` writes raw user buffer; `fileName` with `../` or `\` can escape prefix if host path join is naive; no basename/extension check or size cap.
- **Impact:** Imported template can overwrite/shadow other session files or pollute registry path semantics.
- **Fix:** `path.basename` + strip separators/control chars; allowlist `.docx/.pptx`; cap buffer; generate server-side filename `${id}.${ext}`; test traversal names.

#### TD-14 - Citations: LLM-fabricated references trusted verbatim; stale citations retained on refine
- **Raw refs:** B06 · **Severity:** P1 · **Complexity:** complex · **Decision:** yes (retrieval-derived only?) · **Scope:** M
- **Files:** `src/core/studio-orchestrator.ts:853-855,1238-1243,1302`, `src/core/llm/prompts/v1/index.ts:202,288,299,309`
- **Evidence:** Prompt asks LLM to output `citations`; code accepts them without checking sourceId/locator/snippet against retrieved chunks; empty LLM array discards real retrieved citations; refine copies old citations unchanged despite new chunks/content.
- **Impact:** Fabricated provenance shown to users; core "traceable citations" promise broken.
- **Fix:** Deterministically derive/validate citations from retrieved chunks; drop/repair unmatched entries; never let empty LLM array erase retrieval citations in sources_only; recompute on refine; tests.

#### TD-15 - `sources_only` silently downgraded to `sources_plus_general` when retrieval is empty
- **Raw refs:** B07 · **Severity:** P1 · **Complexity:** simple · **Decision:** yes (fail vs confirm) · **Scope:** S
- **Files:** `src/core/studio-orchestrator.ts:610-621,896`
- **Evidence:** Guard only throws when no chunks AND no instructions AND no project name; otherwise effective mode silently becomes `sources_plus_general` and persisted as if user chose it.
- **Impact:** Users requiring source-only (legal/academic) receive invented content with no warning.
- **Fix:** When requested `sources_only` and retrieval empty, throw a clear localized error (or require explicit confirmation), never silently rewrite mode; test.

#### TD-16 - Test suite red by default: golden timeouts, ffmpeg env dependency, no vitest config
- **Raw refs:** A14, D1 · **Severity:** P1 · **Complexity:** complex test strategy (config fix simple) · **Decision:** timeout policy · **Scope:** M
- **Files:** `test/templates-golden.test.ts:113,237-251`, `test/podcast-video-study.test.ts:125`, `package.json:12-14`, no `vitest.config.*`
- **Evidence:** Default 5s timeout kills apostila/renders under can collect+render; 30s preview loop exceeded under parallel suite (passes 8/8 with `--testTimeout=90000`); ffmpeg assertion fails without system ffmpeg; no committed vitest config; demo not typechecked.
- **Impact:** Permanently red/noisy suite masks real regressions; environment-dependent failures.
- **Fix:** Add `vitest.config.ts` with explicit timeout/pool, per-test timeouts, capability-aware ffmpeg skip, split/shard slow preview loop, add demo tsconfig + typecheck script.

#### TD-17 - License/attribution record incomplete/inaccurate
- **Raw refs:** D2, D6 · **Severity:** P1 · **Complexity:** legal compliance decision for MPL-2.0 · **Decision:** yes (MPL notices/source offer) · **Scope:** S (+ compliance decision)
- **Files:** `LICENCAS_TEMPLATES.md:3,5-13,19,25-44`, `package.json:7,17`, `build.mjs:36`
- **Evidence:** `@resvg/resvg-wasm@2.6.2` is MPL-2.0 and omitted from attribution table; no top-level `LICENSE` despite MIT; Lucide credited but has zero imports (hand-rolled icons); fonts described as distributed but no font files tracked; template counts stale (doc says 5/tool, registry expands to 15/tool, ≥210 total); video "12 components" unverified.
- **Impact:** Compliance/store trust risk; misleading maintenance docs.
- **Fix:** Add MIT LICENSE; add MPL-2.0 entry + packaged notice/source pointer decision; remove/fix Lucide credit; reword fonts section; rewrite counts from registry or drop exact numbers; test/docs note.

#### TD-18 - `src/page.tsx` is a 4,974-line single-component monolith with 96 state variables
- **Raw refs:** C3 · **Severity:** P1 · **Complexity:** complex · **Decision:** module boundaries · **Scope:** L
- **Files:** `src/page.tsx:146-4974`
- **Evidence:** One component owns routing, projects, sources, artifacts, chat, polling, brand kit, export, voices, jobs, diagnostics and all modals; 96 `useState`, 32 async handlers; any state change re-renders whole tree.
- **Impact:** High regression risk, stale-closure/race classes, zero component testability.
- **Fix:** Extract views (`ProjectsHome`, `ModelsCatalog`, `TemplateDetail`, `Workspace` panels, `ExportView`) and hooks (`useGeneration`, `useProjectData`, `useChat`), modal forms into shared components; incremental order starts with generate-config modal, then workspace panels; needs UI test harness first.

#### TD-19 - No-op controls: model selector, Export-tab options, brand alignment collect input never sent
- **Raw refs:** C4 · **Severity:** P1 · **Complexity:** complex (manifest/runtime contract change) · **Decision:** yes (honor or remove each control) · **Scope:** M
- **Files:** `src/page.tsx:187-191,242,284-285,1380-1407,1450-1455,1488-1491,1653-1675,3714-3740,4196-4211`, `manifest.json:313-353`
- **Evidence:** `selectedLlmModel` never in payload; manifest has no model param; export toggles only sent at generation, not on export; brand alignment setters never called, values permanently `right`; values sent in payloads though setters unreachable.
- **Impact:** Silent no-op controls mislead users/support; model choice never applied.
- **Fix:** Decide per control: wire model through manifest/runtime/orchestrator or remove selector; send export options on export or move toggles to generation; add alignment UI or remove state; component tests asserting payloads.

#### TD-20 - Jobs subscription closes over mount-time `activeProject` and never reloads on completion
- **Raw refs:** C5 · **Severity:** P1 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `src/page.tsx:500-516`
- **Evidence:** `sdk.jobs?.subscribe` callback in mount effect (`[]` deps) reads `activeProject` captured as `null`; completion branch never fires; `bootstrap` also stale.
- **Impact:** Finished background jobs never refresh project data.
- **Fix:** Read active project id from existing ref (`activeProjectIdRef`) inside callback or resubscribe; keep callback stable; test.

#### TD-21 - `pollGenerationUntilDone` interval unmanaged; cancel doesn't stop it; project switch overwritten
- **Raw refs:** C6 (+ overlaps C18/TD-59) · **Severity:** P1 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/page.tsx:347,646-687,734,3618-3627`
- **Evidence:** Interval id local to closure, cleared only on success/catch; no unmount/project-switch cleanup; cancel button only sets write-only `genAbortRef` and changes view; tick completion writes artifacts/view without active-project guard, pulling user back to export screen; repeated `loadProjectData` spawns duplicate intervals.
- **Impact:** Leaked intervals, stale poll overwrites newly opened project, cancel appears broken.
- **Fix:** Store interval ref, clear on unmount/project change/cancel; gate writes on `activeProjectIdRef`; make cancel stop poll and set suppress flag (or consolidate into single generation job channel per TD-59).

#### TD-22 - Dialogs lack semantics, focus management, coherent Escape layering
- **Raw refs:** C7 · **Severity:** P1 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/page.tsx:434-455,294,4641-4643,4805-4915`, `src/ui/shared/TemplatePreviewModal.tsx:49-50,56,117-124`, `src/ui/shared/BrandKitModal.tsx:57-69`, `src/ui/shared/StyleCarouselSelector.tsx:18,29,48-59,105-113,226-234,238-257`
- **Evidence:** Zero `role="dialog"`/`aria-modal`/`tabIndex`; preview modal no Escape/role/focus; generic close button unlabeled; global Escape closes `modal` but brand modal separate state => Escape closes config underneath and orphans brand modal; no focus trap/return; carousel works around with capture listener.
- **Impact:** Keyboard/AT users cannot reliably operate/exit dialogs; functional Escape bug for all users.
- **Fix:** One modal shell with role/aria-modal, labelled heading, initial focus, focus trap, focus return, topmost-only Escape; route all modal systems through it.

#### TD-23 - Clickable divs/rows/cells/headings not keyboard-operable
- **Raw refs:** C8 · **Severity:** P1 · **Complexity:** simple · **Decision:** minor for spreadsheet grid · **Scope:** M
- **Files:** `src/ui/shared/BrandKitModal.tsx:72-97`, `src/page.tsx:2115-2124,2501-2507,2612-2630,3109-3114,3400-3406,3425-3431,3887`, `src/ui/shared/LockedChatInputBar.tsx:22-25`
- **Evidence:** Brand dropzone is mouse-only (hidden input display:none); artifact rows/project title rename/spreadsheet cells `onClick` only; dropzone bypasses accept; zero `tabIndex`.
- **Impact:** Letterhead upload, opening artifacts, renaming projects, spreadsheet inspection are mouse-only.
- **Fix:** Native `<button type="button">` for dropzones/rows, explicit rename button, focusable cells (button or roving tabindex), keep drag-drop as enhancement.

#### TD-24 - Overlay portal requirement violated by generate-config, rename-artifact and template preview modals
- **Raw refs:** C2 · **Severity:** P1 · **Complexity:** complex · **Decision:** no (host contract explicit) · **Scope:** M
- **Files:** `src/page.tsx:1814,3837-4625,4628-4821,4866-4915,4954-4971`, `src/ui/shared/TemplatePreviewModal.tsx:48-200`, `src/ui/shared/StyleCarouselSelector.tsx:18,29,238-257`, `src/ui/shared/docs-layout-css.ts:3-4,318-332,344-348`
- **Evidence:** Only generic modal and brand modal portal to `sdk.ui.overlayRoot()` with `absolute inset-0`; generate-config/rename/preview render inline (or body fallback not used); `overlayRoot` prop declared/dead; preview backdrop inside config dialog clips/stacks wrong.
- **Impact:** Overlays clip/stack incorrectly in embedded/windowed host; primary generate flow + previews affected.
- **Fix:** One OverlayRoot helper resolving `sdk.ui.overlayRoot() ?? document.body`; portal all modals; remove/thread unused prop; tests for portal target.

#### TD-25 - UI relies on undocumented action fields and inconsistent envelope checks
- **Raw refs:** C19 (overlaps TD-04) · **Severity:** P1 · **Complexity:** complex · **Decision:** yes (document contract or change UI) · **Scope:** M
- **Files:** `src/page.tsx:304-309,367,805,890,924-933,1002,1127,1149,1233-1235,1493`
- **Evidence:** `async:true`, `action:'delete'`, `action:'delete_many'`, `action:'extract'` not in manifest schemas; rename/delete artifacts use state-changing GET with query actions; response checks alternate `res.ok` vs `res.data.ok`.
- **Impact:** Fragile coupling; strict host validation breaks UI silently; GET mutations cache/log leaks.
- **Fix:** Document exercised fields in manifest (or rename UI), add POST `/artifacts` mutation route with backward-compatible GET, centralize UI response unwrapping; contract tests.

#### TD-26 - Host transport URL/token handling duplicated in 4-5 places; env URL not validated; silent progress failures
- **Raw refs:** A9, B32 · **Severity:** P2 · **Complexity:** complex · **Decision:** host scoped credential already exists; extension-side centralization clear · **Scope:** M
- **Files:** `runtime.ts:75-87`, `src/core/llm/llm-gateway.ts:50-58,103`, `src/core/rag/rag-engine.ts:9-25`, `src/core/engines/podcast-engine.ts:37-47`, `src/core/rag/source-ingestor.ts:493-501`, `demo/runtime.ts:34`
- **Evidence:** Base URL `(MOMAI_API_URL || http://127.0.0.1:8050)` + `X-Session-Token` duplicated; no loopback/HTTPS validation; only LLM sends `x-extension-id` (hardcoded default `momai-docs`, demo shares gateway); `reportHostJobProgress` swallows failures; empty token header sent if env missing.
- **Impact:** Misconfig sends credential to wrong origin and breaks progress silently; header/protocol drift across subsystems.
- **Fix:** One shared host-client module validating URL (loopback/HTTPS), resolving protocol (http/https), using `MOMAI_EXTENSION_ID` / explicit app id, standardizing headers, surfacing progress errors via bridge.log; long-term prefer IPC host transport.

#### TD-27 - Temp export files accumulate; Chromium unsandboxed with env-controlled binary
- **Raw refs:** A10 · **Severity:** P2 · **Complexity:** complex · **Decision:** partial (sandbox fallback) · **Scope:** S for cleanup / M sandbox
- **Files:** `runtime.ts:509-525`, `src/core/engines/html-pdf-engine.ts:22-54,66-82`, `src/core/engines/podcast-engine.ts:161-182`
- **Evidence:** `open:true` export writes to fixed shared `os.tmpdir()/momai-docs-open` and never deletes; spawns platform opener; Chromium binary trusts `CHROME_PATH`/`EDGE_PATH`/`CHROMIUM_PATH` and runs `--no-sandbox`; no shell injection in spawn args; ffmpeg resolved from PATH without timeout.
- **Impact:** Sensitive docs linger in predictable temp dir; disk fills; unsandboxed browser widens TD-02 impact.
- **Fix:** Use `mkdtempSync` unique dirs + cleanup/return bytes to host; validate env browser paths as regular executable files; drop `--no-sandbox` when possible with logged fallback; add spawn timeouts.

#### TD-28 - Declared manifest permissions do not describe real capability surface
- **Raw refs:** A11 · **Severity:** P2 · **Complexity:** complex · **Decision:** yes (host capability model) · **Scope:** M
- **Files:** `manifest.json:118-123`, `demo/manifest.json:70`, `runtime.ts:37-41`, `src/core/types.ts:284-310`, `src/page.tsx:552-554,1297-1304,1539-1545,4514`, `demo/page.tsx:81-83`, `demo/page.tsx:691-698`
- **Evidence:** `chat:messages` declared but `sendStructuredResponse` never called; UI uses SDK billing/clipboard/notifications/badge/jobs/llm/tts/storage/direct `/llm/*` paths; demo declares only network yet uses KV and billing; worker uses direct fs/child_process/network beyond permission strings.
- **Impact:** Permission prompts/reviewers cannot trust manifest; over/under-declaration.
- **Fix:** Reconcile with host capability model; declare needed capabilities or remove dead `chat:messages`/bridge method; add manifest-vs-usage check/CI note.

#### TD-29 - State-changing artifact rename/delete exposed as GET requests
- **Raw refs:** A12 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `manifest.json:196,404-413`, `runtime.ts:301-322`, `src/page.tsx:924,933`
- **Evidence:** Only GET `/artifacts`; UI mutates via query `action=rename|delete`.
- **Impact:** Caches/prefetch/retries can repeat/leak mutations; URL logs leak titles.
- **Fix:** Add `POST /artifacts` (and/or explicit rename/delete routes) mapped to same tool, migrate UI to POST, keep GET read-only + backward compatibility one release; tests.

#### TD-30 - Generation queue global, unbounded, in-memory; cancellation/restart semantics fragile
- **Raw refs:** A13 · **Severity:** P2 · **Complexity:** complex · **Decision:** yes (queue bound/concurrency/durability) · **Scope:** M
- **Files:** `runtime.ts:43-68,353-491`, `src/core/studio-orchestrator.ts:95-111,477-478,940-943`, `src/page.tsx:1230-1273`
- **Evidence:** One promise chain serializes all generations; no bound/backpressure; async returns queued while closures with big base64 accumulate; queue/progress only in memory (restart loses jobs, UI polls 10 min); `genKey = requestId || projectId` collides; cancelled-id set leaks; refine not queued races versioning; custom template registry reloaded per call causes race.
- **Impact:** One heavy job blocks all projects; memory growth; hung UI after restart; races.
- **Fix:** Bounded queue with per-project policy (or small worker pool), durable job records in declared collection/work or clear persistence contract, require requestId async, clean cancelled ids in finally, serialize refine per artifact, cache custom templates with invalidation.

#### TD-31 - Dead code, stale build artifact and false/stale diagnostics metadata
- **Raw refs:** A15, C22, D7 (stale chat-project-bar part), C22 · **Severity:** P2 · **Complexity:** simple · **Decision:** yes for `chat-project-bar` keep/delete · **Scope:** M
- **Files:** `src/chat-project-bar.tsx:1-37`, `build.mjs:10-13,48`, `tsconfig.ui.json:19`, `manifest.json:171-185`, `runtime.ts:572`, `src/core/types.ts:307-310`, `storage-ipc.ts:71-105,141-174`, `src/ui/MiniDocumentThumb.tsx`, `src/ui/shared/LockedChatInputBar.tsx`, `src/page.tsx:31-45,168-178,238,294,325,347,502,557,1445,1746-1781,4627-4917`
- **Evidence:** `chat-project-bar` typechecked/logged as built but not in build entries/manifest; stale `dist/chat-project-bar.js` on disk; unused bridge methods; diagnostics hardcodes version `1.0.0` vs `1.2.0`; `MiniDocumentThumb` (373 lines) and `LockedChatInputBar` (67 lines) unused; write-only state (`studioTab`, `filteredProjects`, `featuredTools`, `capabilities`, `diagnostics`, `genAbortRef`), unreachable diagnostics/credits modals, unused icon imports.
- **Impact:** Misleading build log, phantom entry risk, maintenance/typecheck burden, dead state re-renders.
- **Fix:** Delete unused components/state/modals/imports or wire chat-project-bar properly; fix build log and stale dist (not tracked); source diagnostics version from manifest/package; remove/justify unused bridge methods; enable `noUnusedLocals` in UI tsconfig where safe.

#### TD-32 - Packaging/build is coupled to sibling tree; worker externals/deps unverified
- **Raw refs:** A16 (+ parts D7/C16) · **Severity:** P2 · **Complexity:** complex · **Decision:** host packager policy · **Scope:** M
- **Files:** `package.json:9-14,16-42`, `build.mjs:25,36,48`, `demo/package.json:1-17`, `demo/build.mjs:3,36`
- **Evidence:** `package` runs `../package-extension.mjs` outside repo; worker marks all runtime deps external (shipment depends on packager copying node_modules/WASM; no smoke test); demo build imports esbuild with no devDeps/scripts and only works inside parent install; dead externals `@heroicons/react`, dead devDep `lucide-react`; main UI not minified/tree-shaken (demo is); no sourcemaps.
- **Impact:** Clean clone cannot package/verify; packager change can ship crashing worker; dead deps/externals drift.
- **Fix:** Bring packaging wrapper/instructions in-tree, add post-package smoke check booting `dist/runtime.js` with stub IPC, declare demo build devDeps/scripts or build via root, prune dead externals/deps, align minify/treeShaking decision.

#### TD-33 - No CI, lint, format or Node engine pinning
- **Raw refs:** D8 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** S-M
- **Files:** `package.json:9-15`, `build.mjs:34`, no `.github/`, no eslint/prettier config
- **Evidence:** No workflow runs typecheck/tests; no lint/format; no `engines` despite node20 target; no dev setup docs in READMEs.
- **Impact:** Quality gates depend on one machine; red suite/drift persist unnoticed.
- **Fix:** Add GitHub Actions workflow (install frozen, typecheck, tests with fixed timeouts/ffmpeg); add `engines`; minimal lint/format or explicit rationale; document dev commands.

#### TD-34 - Demo abuse controls are cosmetic; racy one-page limit; unbounded instruction length
- **Raw refs:** A17 · **Severity:** P2 · **Complexity:** complex · **Decision:** yes (quota model) · **Scope:** M
- **Files:** `demo/demo-chat-guard.ts:6,14-27,38-50,55-150,152-185`, `demo/runtime.ts:130-193,219-278`, `demo/DemoChatBar.tsx:130-145,165-174`, `demo/page.tsx:691-698`
- **Evidence:** Keyword allowlist passes on-topic keyword framed abuse; prompt sentinel is policy not boundary; no rate limit/quota/concurrency; generate instruction only trimmed (no maxLength in textarea); one-page limit check-await-write race; whole demo state incl. base64 docs in one KV blob; client/server guard behavior diverges.
- **Impact:** Demo LLM cost/abuse exposure, duplicate artifacts under concurrency, growing KV write cost.
- **Fix:** Server-side quota/counters + mutex around generation/atomic state update; cap instruction length; store binaries via sessionFiles or separate keys; document keyword guard as prefilter; align client error UX with server.

#### TD-35 - Docs/copy claims vs shipped reality: 14 vs 17 tool ids, promised task queue, TTS retention, stale locale copy
- **Raw refs:** A19 (+ D14 = TD-83) · **Severity:** P2 · **Complexity:** simple · **Decision:** no (counts consistency; retention implement/remove) · **Scope:** S
- **Files:** `src/core/types.ts:1-18`, `manifest.json:125,164-168,324-342`, `src/ui/shared/tool-catalog.ts:19-165,226-235`, `demo/demo-chat-guard.ts:11-12`, `demo/page.tsx:318,437`, `src/core/engines/podcast-engine.ts:238-262`
- **Evidence:** Product says 14 models/tools while type union/manifest enum expose 17 (`letterhead`, `faq`, `newsletter` missing from catalog); manifest promises "task queue" with no backing collection; `tts_cache` retentionDays 90 exists but extension never prunes (host may purge based on metadata—verify); demo copy asserts counts.
- **Impact:** Store/LLM-facing copy contradicts runtime; users cannot trust manifest prose.
- **Fix:** Single canonical tool list + test (ToolId union ↔ manifest enum ↔ catalog); remove task queue claim or implement durable queue; verify/implement TTS retention pruning; align copy counts.

#### TD-36 - SDK host boundary is all `any`; ~150 `any` overall; demo/chat-bar outside typecheck
- **Raw refs:** A20, D9, C26 · **Severity:** P2 · **Complexity:** complex · **Decision:** no · **Scope:** L
- **Files:** `src/sdk-shim.d.ts:1-43`, `src/page.tsx` (66 any), `src/core/engines/docx-pdf-engine.ts` (18), `runtime.ts` (14), `storage-ipc.ts` (9), `tsconfig.json:15-20`, `tsconfig.ui.json:16-23`, `demo/` (no tsconfig)
- **Evidence:** `momai:sdk` default + ~27 named exports all `any`; named import `ContextMenu` unverified by types; asset declarations miss jpeg/webp; demo excluded from typecheck; `skipLibCheck` on.
- **Impact:** Host SDK typos/drift invisible; riskiest surfaces untyped; UI refactors unsafe.
- **Fix:** Minimal typed SDK interfaces for actually used surface shared by main/demo; add `tsconfig.demo.json` + typecheck script; ratchet `any` in big files; add asset declarations; reduce `skipLibCheck` only if feasible.

#### TD-37 - Silent truncation at hardcoded list limits (200/100)
- **Raw refs:** A22 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `runtime.ts:142-144,188-192,323-328`, `src/core/studio-orchestrator.ts:1317-1318`
- **Evidence:** Project open sources/artifacts limit 200; route listings 200/100; bundle export caps 200 each; no `truncated`/total metadata.
- **Impact:** Large projects lose tail silently in UI/export/backup.
- **Fix:** Paginate or return `{total,truncated}`; export iterates pages until exhausted.

#### TD-38 - Visual QA is a false-pass machine; repairs counted without repairing; contrast fix discarded
- **Raw refs:** B12 · **Severity:** P2 · **Complexity:** complex · **Decision:** yes (QA promise) · **Scope:** M
- **Files:** `src/core/qa/visual-qa.ts:43-129`, engines `docx-pdf-engine.ts:1155-1167,2078-2085`, `pptx-engine.ts:143-163`, `video-engine.ts:751-760`, `study-data-engines.ts:260-265,383-388`, `letterhead-engine.ts:227-303`
- **Evidence:** `repairsApplied`/`autoRepaired` set without repairing overflow/collision/etc; `passed` effectively always true; only pptx uses `adjustedTokens`; docx hardcodes overflow 0; video/pptx metrics fabricated; invalid hex yields NaN luminance and passes contrast.
- **Impact:** Persisted QA claims visual verification that never happened; tests enshrine fiction.
- **Fix:** Implement real checks against rendered output + apply token fixes everywhere, or rename/report honestly with unrepaired issues; validate hex in `hexToRgb`; add failing-overflow test.

#### TD-39 - Generation pipeline: ~9 sequential LLM calls, no AbortSignal/deadline, leaked cancelled ids, fragile retry/capabilities
- **Raw refs:** B13, B26 (shared gateway) · **Severity:** P2 · **Complexity:** complex · **Decision:** no (retry policy clear) · **Scope:** L
- **Files:** `src/core/studio-orchestrator.ts:95-111,461-948,950-1198`, `src/core/llm/llm-gateway.ts:50-135,309-365,447-457`
- **Evidence:** No signal passed to LLM calls; cancellation only at checkpoints; `__CANCELLED__` sentinel leaks; cancelled ids cleaned only on start; files written before cancel checkpoint; gateway fetch capabilities every call, retries deterministic 400/404 five times, fabricates capabilities on non-OK, network throw uncaught, vision unavailable gate inverted in pptx selector.
- **Impact:** Long hangs, broken-feeling cancel, wasted cost, wrong capability budgeting/vision acceptance.
- **Fix:** One AbortController/deadline per generation threaded through LLM/embedding/render; cleanup in finally; typed cancellation error; cache capabilities short TTL; retry only 408/429/5xx/network; honest capabilities/vision errors.

#### TD-40 - Structured output validation vacuous (`OPEN_OBJECT_SCHEMA`), slot warnings dropped, engines assume shapes
- **Raw refs:** B14 · **Severity:** P2 · **Complexity:** complex · **Decision:** strictness vs repair cost · **Scope:** L
- **Files:** `src/core/studio-orchestrator.ts:59,691-812`, `llm-gateway.ts:216-246,367-445`, `docx-pdf-engine.ts:211-616`
- **Evidence:** `z.record(z.string(), z.any())` accepts any JSON; enforcement only truncates/slices top-level; missing required strings fabricate placeholders; warnings discarded; engines iterate `sec.paragraphs || []` which iterates characters if LLM returns string.
- **Impact:** Malformed LLM output silently becomes mangled documents.
- **Fix:** Per-tool zod schemas derived from slots (types + nested arrays), surface/persist warnings, fail loudly on shape violations; tests.

#### TD-41 - JSON recovery corrupts string content and accepts truncated objects; repair call loses original user context
- **Raw refs:** B15 · **Severity:** P2 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/core/llm/llm-gateway.ts:137-214,404-426`, `src/core/llm/prompts/v1/index.ts:315-327`, `src/core/studio-orchestrator.ts:688-691`
- **Evidence:** Regex `,\s*([}\]])` rewrites inside string values; truncated JSON auto-closed and returned as complete; line 173 no-op replace; mismatched closers ignored; repair prompt drops original user context/sources; `truncateSmart` can amputate text.
- **Impact:** Silent content corruption; truncated generations appear valid.
- **Fix:** String-aware cleanup or drop regex; mark recovered-truncated results for retry/extension; include original prompt context in repair; remove no-op; tests for strings containing `",}"`.

#### TD-42 - RAG retrieval policy bugs: vector suppresses lexical, coverage forces irrelevant chunks, FTS unescaped, hardcoded embedding model, first chunk budget
- **Raw refs:** B16 · **Severity:** P2 · **Complexity:** complex · **Decision:** retrieval policy · **Scope:** M
- **Files:** `src/core/rag/rag-engine.ts:9-52,95-120,170-228,341-360`, `src/core/studio-orchestrator.ts:599-608`
- **Evidence:** `else if` skips lexical when vector hits exist; coverage appends best chunks regardless similarity; raw query passed to FTS5 (operators can throw); stored embedding model hardcoded `embeddinggemma-2` while host model discarded; first chunk skips `maxChars`; MMR mixes incompatible scales.
- **Impact:** Irrelevant citations/context, FTS syntax failures breaking generation, silent retrieval degradation on model change.
- **Fix:** Fuse vector+lexical; coverage only above relevance floor; escape/quote FTS terms; store host model/dimension and re-embed on mismatch; enforce budget including first block; document/calibrate score fusion; tests.

#### TD-43 - Index lifecycle performance: full-project chunk scans per retrieve, sequential embedding batches, fire-and-forget indexing behind `ready`
- **Raw refs:** B17 · **Severity:** P2 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/core/rag/rag-engine.ts:95-120,159-173`, `src/core/studio-orchestrator.ts:238-280,712-725`
- **Evidence:** `addSource` marks ready while `void indexChunks().catch(()=>{})`; sequential batches of 16; retrieve re-lists up to 1000 chunks and self-heals only first 32; per-chapter retrieve repeats scans.
- **Impact:** Semantic search silently missing; latency grows with project size/chapters.
- **Fix:** Real indexing job status transitions (`indexing→ready/failed`), bounded concurrency/backoff, page self-heal, cache active chunks per generation.

#### TD-44 - ffmpeg/TTS failure handling yields silently wrong media; no ffmpeg timeouts
- **Raw refs:** B18 · **Severity:** P2 · **Complexity:** complex · **Decision:** partial-success reporting · **Scope:** M
- **Files:** `src/core/engines/podcast-engine.ts:161-189,228-303`, `src/core/engines/video-engine.ts:633-660,783-807,950-1004`, `src/core/studio-orchestrator.ts:1064-1124`
- **Evidence:** Podcast spawns bare `ffmpeg` (video resolves candidate); on ffmpeg failure returns concatenated raw segments as mp3 and 1s silence as wav; one TTS failure aborts podcast while video silently substitutes silence; video clip failure caught empty and still `ready` with no mp4; no spawn timeout/kill; orchestrator ignores `ffmpegAvailable`.
- **Impact:** Users receive playable-looking wrong/silent media marked ready; hung generation if ffmpeg hangs.
- **Fix:** Shared ffmpeg runner with binary resolution+timeout; propagate per-scene/turn failures into artifact status/warnings; never fabricate silence as normal deliverable; check available/buffer in orchestrator; failure-injection tests.

#### TD-45 - Ingestion fidelity: XLSX sheet/cell handling, locale-inconsistent locators, entity gaps, fake summary
- **Raw refs:** B19 · **Severity:** P2 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/core/rag/source-ingestor.ts:44-68,87-103,105-176,178-234,236-302,514-520`
- **Evidence:** Sheet keys lexicographically sorted (`sheet10` before `sheet2`); only `<v>` cells read (inlineStr, rich text, dates, bools lost); PPTX locator English `Slide N`, PDF `p. N` while DOCX/XLSX localized; heading regex precedence issues; XML decoder misses numeric entities/`&nbsp;`; summary = first 280 chars; WebP mislabeled JPEG.
- **Impact:** Wrong citations/locators, lost spreadsheet data, mixed-language citations.
- **Fix:** Structure-aware XLSX/DOCX parsing (numeric sheet order, cell types), centralized localized locators, proper XML entity decoding/parser, label preview vs summary, correct mime from magic bytes.

#### TD-46 - Letterhead engine: PDF AcroForm values written to source PDF and lost; DOCX split runs missed; hardcoded safe zones
- **Raw refs:** B20 · **Severity:** P2 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/core/engines/letterhead-engine.ts:40-89,96-159,166-316`
- **Evidence:** Background embedded before form filling; form values set on source PDF never copied to output (warnings always []); DOCX placeholder regex over raw XML fails when split across `<w:t>` runs and can match attributes; PDF safe zone hardcoded regardless page size/orientation; DOCX pageCount always 1; margins only first `<w:pgMar>`.
- **Impact:** Core letterhead preservation silently loses form values and unfilled placeholders.
- **Fix:** Copy form fields into output or flatten at rects; run-aware DOCX replacement; compute safe zones from page geometry; report unfilled placeholders; tests asserting form values present.

#### TD-47 - Spreadsheet formula injection in CSV/Anki export
- **Raw refs:** B21 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `src/core/engines/study-data-engines.ts:391-427`
- **Evidence:** `escCsv` only doubles quotes; cells starting with `= + - @` tab/CR from LLM/user content emitted verbatim into CSV/TSV.
- **Impact:** Generated study content can execute formulas/DDE when opened in Excel/Sheets.
- **Fix:** Neutralize leading formula triggers (prefix `'` or tab per OWASP) in CSV and TSV text cells; tests.

#### TD-48 - Source-discovery reliability scores spoofable by hostname substring
- **Raw refs:** B22 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** M
- **Files:** `src/core/rag/source-discovery.ts:4-24,70-91,151-153`
- **Evidence:** Unanchored regexes match `evil.gov.attacker.com`, `fakewikipedia.org.evil.com`, etc., giving high reliability; suggestions not passed through URL safety policy.
- **Impact:** Users steered to attacker sources wearing trust labels; feeds SSRF/prompt injection.
- **Fix:** Registrable-domain suffix matching (host === domain or endsWith `.gov` etc.), run suggestions through safety policy; tests.

#### TD-49 - Test coverage gaps on critical paths; weak self-referential assertions
- **Raw refs:** B23, D13, C28 · **Severity:** P2 · **Complexity:** complex (prioritization/harness) · **Decision:** release-blocking paths · **Scope:** L
- **Files:** `test/*`; notably absent: page/modals/widget component tests, ingestion formats (PDF/DOCX/PPTX/XLSX/URL/YouTube), most export formats, storage IPC, main runtime dispatch, bundle round-trip, source discovery, custom templates, SSRF/zip/token security, failure injection; golden tests assert magic bytes + own QA; chat-studio bridge stub diverges from real RAG bridge; no `momai:sdk` mock/alias.
- **Impact:** Regressions found by users; green suite creates false confidence.
- **Fix:** Prioritize ingestion fixtures, runtime dispatch/export matrix, page smoke/interaction tests for generate/refine, faithful shared in-memory bridge, strengthened golden assertions (page count/text extraction), SDK mock alias.

#### TD-50 - Form labels, focus indication and icon-only accessible names inconsistent
- **Raw refs:** C9 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** M
- **Files:** `src/page.tsx:2202,2285,2585-2591,3938,4127-4262,4641-4643`, `src/chat-project-bar.tsx:23-34`, `src/ui/shared/LockedChatInputBar.tsx:50`, `TemplatePreviewModal.tsx:71-96,117-124`, `BrandKitModal.tsx:62-69,126-133`, `StyleCarouselSelector.tsx:105-113,226-234`, `docs-layout-css.ts`
- **Evidence:** Zero `htmlFor`; selects unlabeled; `focus-visible` only once; 21 `focus:outline-none`; 59 `title` vs 17 `aria-label`; hover-only remove source button; modal close unlabeled.
- **Impact:** Screen-reader/keyboard/touch users lose labels, focus and destructive actions.
- **Fix:** `id/htmlFor` or wrapping labels, `aria-label` on icon buttons using translations, `focus-visible` rings, visible row actions (also on focus-within).

#### TD-51 - Chat persistence built from stale `chatMessages` closure; resume duplicates stopped message
- **Raw refs:** C10 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** M
- **Files:** `src/page.tsx:1578-1582,1595-1611,1694-1728,2962`
- **Evidence:** Final saved array spreads pre-push captured `chatMessages`; resume filters state then immediately calls handler with stale closure; rapid asks can lose/duplicate messages; fake streaming doesn't set busy so send remains enabled.
- **Impact:** Reloaded conversations duplicate stopped answers or lose latest exchange.
- **Fix:** Persist from latest state/ref via functional update, drive resume through same state pipeline, set busy during stream; add tests.

#### TD-52 - Many async actions fail silently or discard user input before knowing result
- **Raw refs:** C11 · **Severity:** P2 · **Complexity:** simple · **Decision:** minor error presentation · **Scope:** M
- **Files:** `src/page.tsx:77,102,298-317,598,637,793-856,921-941,1123-1196,1227,1319-1320,298-317,4006-4056`, `src/ui/shared/BrandKitModal.tsx:40-44`, `src/widget-studio.tsx:17,29-30`, `src/chat-project-bar.tsx:16,19`
- **Evidence:** Non-ok responses show nothing; rename dialog closes on failure; suggestion removed before approval and lost on error; inline add-link/text clears input and closes before await with no catch; brand extract has no catch; widget/chat-bar `.catch(()=>{})` conflates error with empty.
- **Impact:** Users believe saves/deletes succeeded or lose typed input with no diagnostic.
- **Fix:** Keep input until success, standardized error banner/inline errors, log unexpected catches, separate loading/error/empty states.

#### TD-53 - Destructive actions execute immediately with no confirm/undo/busy guard
- **Raw refs:** C12 · **Severity:** P2 · **Complexity:** simple · **Decision:** yes (confirm vs undo) · **Scope:** S
- **Files:** `src/page.tsx:932-941,978-1019,1123-1134,1938-1946,2484,2586,4088,4855-4860,4942-4950`
- **Evidence:** Delete project/bulk/artifact/remove source fire immediately from context menus/buttons with no confirmation, undo, or in-flight disable; double-click can repeat.
- **Impact:** Irreversible data loss from stray click especially in context menus.
- **Fix:** Confirmation modal for project/artifact/bulk (reuse modal shell), undo toast for source removal, disable while busy; tests.

#### TD-54 - Optimistic source/chat updates can land in wrong project after switch; restored chat overwrites new messages
- **Raw refs:** C13 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** M
- **Files:** `src/page.tsx:783-790,1021-1121,1613-1631`
- **Evidence:** Optimistic `setSources` lacks active-project guard; openProject restores stored chat without checking current messages empty.
- **Impact:** Cross-project source contamination (wrong grounding) and lost messages.
- **Fix:** Gate async completions on `activeProjectIdRef.current === projectId`; only restore chat when list empty; tests.

#### TD-55 - Preview SVGs rebuilt every render; only page 1 displayed in grids/carousel
- **Raw refs:** C14 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `src/ui/shared/StyleCarouselSelector.tsx:190`, `src/page.tsx:2341-2352`, `src/ui/shared/TemplatePreviewModal.tsx:43,71-96,132-137,149,181`, `src/ui/shared/template-preview-svg.ts:815-930`
- **Evidence:** No `useMemo`/`memo` in UI; builder always constructs 5 pages; cards/thumbnails only use page 0; zoom/wheel re-renders rebuild all pages; active SVG rendered twice.
- **Impact:** String churn/layout thrash in generate flow.
- **Fix:** Memoize by template/token/locale/brand key, add first-page/lazy builder for thumbnails, `React.memo` cards/modal.

#### TD-56 - Streaming chat and autocomplete re-render entire page and re-parse localStorage per tick
- **Raw refs:** C15 · **Severity:** P2 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/page.tsx:228-230,1694-1720`, `src/ui/useAutocomplete.tsx:40-154`, `src/ui/ChatMarkdown.tsx:174-324`
- **Evidence:** 18ms fake stream ticks map messages + effect parses up to 500 history entries from localStorage; `historyRef` unused by readers; ChatMarkdown un-memoized re-parses full markdown each render; chat state unbounded in-session.
- **Impact:** Jank/CPU burn during every answer, worse with long conversations.
- **Fix:** Memoize ChatMarkdown/message rows, cache autocomplete history in ref/state with debounced persist, isolate chat panel state from monolith.

#### TD-57 - Bundle ships ~7 MB page.js with 4.8 MB inlined card images and all catalogs in 42-line widget
- **Raw refs:** C16, D7 (bundle size) · **Severity:** P2 · **Complexity:** complex · **Decision:** yes (asset delivery) · **Scope:** M
- **Files:** `build.mjs:8-26,39-49`, `src/ui/modelCardArtwork.ts:1-35`, `assets/cards/*.jpg`, `src/widget-studio.tsx:1-42`, `src/ui/i18n.ts:39-63`, `src/ui/shared/ModelCard.tsx:27`
- **Evidence:** Main UI inlines all jpg/png as data URLs without minify/treeShaking; 14 images 4.79 MB; observed `dist/page.js` 6.99 MB; widget imports full i18n catalogs (~193 KB source) for two strings (205 KB bundle); images eager no lazy/dimensions; observed `dist/chat-project-bar.js` stale.
- **Impact:** Multi-megabyte parse per open, package/update bloat, unnecessary widget cost.
- **Fix:** Downscale/compress card art, decide external asset vs inline, enable minify/treeShaking, lazy-load images with dimensions, split minimal i18n dictionary for widget, add bundle-size budget check after verifying packager.

#### TD-58 - Three preview implementations; backend preview route unused; fabricated template ids
- **Raw refs:** C17 · **Severity:** P2 · **Complexity:** complex · **Decision:** yes (canonical preview fidelity) · **Scope:** L
- **Files:** `src/ui/shared/template-preview-svg.ts:815-930`, `src/ui/MiniDocumentThumb.tsx:5-373`, `src/page.tsx:1806-1810,3319-3337`, `manifest.json:194,298`, engine `previewSvgs` generators
- **Evidence:** Local SVG previews, unused React thumbnail component, and backend engine previews coexist and can drift; `/templates/preview` and `render_preview` never called by UI; UI invents template ids (`{tool}-formal/simples/timbre`) when API returns none.
- **Impact:** Users choose using approximations; fabricated ids hit runtime with undefined behavior.
- **Fix:** Decide canonical preview path (call cached route or document illustrative local preview), source fallback templates from registry, delete loser implementation; parity test.

#### TD-59 - Generation completion has three channels; queued-job loop times out silently and shares one storage key
- **Raw refs:** C18 (overlaps C5/C6 TD-20/TD-21) · **Severity:** P2 · **Complexity:** complex · **Decision:** no · **Scope:** M
- **Files:** `src/page.tsx:503-509,628-636,646-687,737-749,1223-1226,1236-1274,1318-1320`
- **Evidence:** Job subscription + interval poll + queued loop all complete generations; 10-min loop expiry hides still-running backend job and shows generic failure; single `sessionStorage['momai-docs:active-gen']` overwritten by second generation and deleted by first's finally; loop lacks unmount cancellation.
- **Impact:** False failure after long generation; broken resume with concurrent generations.
- **Fix:** Consolidate on one completion channel keyed per request id; on timeout keep running-in-background link to jobs; cleanup on unmount/project change.

#### TD-60 - Error/loading states truncated/raw/indistinguishable; no error boundary
- **Raw refs:** C23 · **Severity:** P2 · **Complexity:** simple · **Decision:** minor presentation · **Scope:** M
- **Files:** `src/page.tsx:2182-2189,3498-3500,4807-4809,2962,2972-2976,3281,3303`, `src/widget-studio.tsx:29-30`
- **Evidence:** Error banner single-line truncate; raw JSON fallback preview; diagnostics renders null; global `busyMessage` blocks chat sends during unrelated export/generation; widget loading/error/empty same UI; no ErrorBoundary; media failures no retry.
- **Impact:** Users cannot read/copy errors; internal shapes leak; one bad artifact can white-screen studio.
- **Fix:** Expandable/copyable banner, proper unsupported-preview state, retry media, per-action busy states, error boundary with recovery.

#### TD-61 - Mobile/responsive gaps: projects unreachable on small screens, undersized touch targets
- **Raw refs:** C24 · **Severity:** P2 · **Complexity:** complex · **Decision:** yes (mobile projects nav) · **Scope:** M
- **Files:** `src/ui/shared/docs-layout-css.ts:223,286-303`, `src/page.tsx:1934-1945,2024-2033,2191-2258,2229-2273,2387-2403,2486-2488,3216,3538-3558`, `TemplatePreviewModal.tsx:52-69`
- **Evidence:** Sidebar (only projects list) hidden below 720px; toggle ineffective; touch targets h-6/w-6/p-0.5 below 40px; preview header no wrap; video min-height overflow; workspace center min-width persists on mobile.
- **Impact:** Phone users cannot reach projects; hard to tap primary controls; clipped headers.
- **Fix:** Mobile projects drawer/tab reusing list, larger touch targets, wrapping/collapsed preview actions, remove video min-height on small screens, responsive tests.

#### TD-62 - Extensive duplicated JSX/handlers/decode loops/source-add flows in UI
- **Raw refs:** C25 · **Severity:** P2 · **Complexity:** complex · **Decision:** no · **Scope:** L
- **Files:** `src/page.tsx` multiple ranges: `367-373,411-417,890-900,1021-1196,1493-1503,1613-1631,2148-2178,2197-2298,2740-2784,3048-3103,3650-3708,3943-3959,4264-4324,4349-4577,2683`
- **Evidence:** Queue button duplicated; category filters/search inputs duplicated across home/models sharing query state; base64 loop x4; source-add x5 divergent; discover x3; collapsible sections x3; voice selects duplicated; generating cards duplicated; export actions overlap; chat list keyed by array index despite stable ids on assistants.
- **Impact:** Fixes must be replicated up to five times; error behavior already diverged; index keys cause wrong row reuse on resume/removal.
- **Fix:** Extract shared service/hooks/components (`decodeBase64ToBlob`, addSource service, DiscoverSourcesPanel, CollapsibleSection, VoiceSelects, GeneratingItemCard, ExportActions, ModelSearchControls); stable message ids; key by id.

#### TD-63 - Missing literal i18n keys and fallback-to-Portuguese in live UI
- **Raw refs:** D4 · **Severity:** P2 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `src/page.tsx:1431,1435,1467,1468,2430`, `src/core/translate.ts:18-32`, `src/locales/*.ts`, `test/i18n.test.ts:34-40`
- **Evidence:** Catalogs cell-complete for existing entries (767 keys, 0 missing locales), but literal `t('Revisão')`, `t('Aplicando revisão...')`, `t('Documento atualizado')`, `t('{title} foi revisado no MomAI Docs.')`, `t('Ver fontes selecionadas')` and others absent; unknown keys fall back to Portuguese; no test checks literal key usage.
- **Impact:** Mixed-language refine notifications/labels for en/es/fr/de/it users.
- **Fix:** Add all missing literal keys (5 locales, matching placeholders), add test extracting literal `t(...)`/`tr(...)` keys and asserting catalog presence.

#### TD-64 - `SKILL.md` materially incomplete vs manifest tool surface
- **Raw refs:** D5 · **Severity:** P2 · **Complexity:** simple · **Decision:** minor wording · **Scope:** S
- **Files:** `SKILL.md:12,16-21`, `manifest.json:212,221,298,322-342,351`
- **Evidence:** SKILL.md omits generate toolIds `resume`, `lesson_plan`, `meeting_minutes`, `contract`, `faq`, `newsletter`; no rules for confirm-before-delete/import, custom template analyze/save flow, brand kits, `asyncJob` polling; manifest copy clean.
- **Impact:** Main-chat assistant under-offers features and lacks destructive-action guardrail.
- **Fix:** Extend enumeration and golden rules; add test asserting every manifest toolId appears in SKILL.md.

#### TD-65 - No encoded typing in SDK surface/demo typecheck (merged with TD-36? kept separate in raw audit) -- see TD-36
- **Raw refs:** D9/C26/A20 consolidated into TD-36. This placeholder is intentionally not duplicated.

#### TD-66 - UI strings/category logic/numbers coupled to Portuguese; Google Fonts network import
- **Raw refs:** C20, A21 · **Severity:** P3 · **Complexity:** simple · **Decision:** minor (self-host vs accept) · **Scope:** M
- **Files:** `src/page.tsx:174,2514-2518,1752-1753,1785,2225,2266`, `src/ui/shared/StyleCarouselSelector.tsx:72-79`, `src/ui/shared/template-preview-svg.ts:180-190,604`, `src/ui/shared/docs-layout-css.ts:2,403-493`, `src/ui/MiniDocumentThumb.tsx:45,125,167-168,214-218,236-242`
- **Evidence:** Raw `Link` label; categories/profile compare Portuguese literals (`'Todos'`, `'Acadêmico'`, `'Oficial'`); untitled detection duplicated/literal; preview metrics use Portuguese comma/hardcoded numbers; CSS imports Google Fonts at runtime (`Instrument Serif`/`Plus Jakarta Sans` only demo classes; root uses Inter not imported); MiniDocumentThumb has more hardcoded PT and number `2.430`.
- **Impact:** Mixed-language UI, broken category logic if localized, privacy/offline/network dependency, render-blocking font request.
- **Fix:** Route strings through `t()`, stable category ids, reuse `isUntitledProject`, `Intl.NumberFormat(locale)`, self-host/drop fonts; tests.

#### TD-67 - Hardcoded colors outside theme tokens
- **Raw refs:** C21 · **Severity:** P3 · **Complexity:** simple · **Decision:** yes for brand/demo exceptions · **Scope:** S
- **Files:** `src/page.tsx:2060-2086,2312,2698-2701`, `src/ui/shared/ModelCard.tsx:18,31,37`, `src/ui/shared/docs-layout-css.ts:114,136,365,374,517-523`, `src/ui/shared/template-preview-svg.ts` (hardcoded doc colors)
- **Evidence:** Inline logo hex literals, `text-white`/`border-white`/`bg-black` palette classes, demo button fixed light colors `#C4D7FA/#1E3A8A`, preview builders ignoring tokens.
- **Impact:** Theme token rule violation; demo illegible in dark theme; preview fidelity drift.
- **Fix:** Move to CSS variables per theme, replace palette classes with semantic tokens (or documented on-image exceptions), make preview builders consume tokens.

#### TD-68 - Dead code/dependency surface (merged into TD-31 and TD-81)
- **Raw refs:** C22/A15/D11 cross-references; no separate item.

#### TD-69 - Duplicated utility implementations across core engines with divergent behavior
- **Raw refs:** B25 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** L
- **Files:** escape functions in `html-pdf-engine.ts:13`, `docx-pdf-engine.ts:92`, `pptx-engine.ts:68`, `video-engine.ts:56`, `study-data-engines.ts:7`, `letterhead-engine.ts:22`, `visual-charts-png.ts:5`; `toWinAnsiSafe` docx:102/pptx:76/letterhead:31; hex parsing docx:82/pptx:85/qa:5; `stripSourceTag` pptx:18/video:48; `formatSrtTime` podcast:191/video:162; ffmpeg runners podcast:161/video:648; text wrappers many.
- **Evidence:** Copies already diverged (letterhead escapes `'` as `&apos;`, docx doesn't; visual-charts `esc` safe while others interpolate tokens raw); fixes require ~7 edits.
- **Impact:** Inconsistent escaping/encoding perpetuates TD-02-class bugs; ffmpeg runners diverged.
- **Fix:** One `core/util/text.ts` and `core/util/media.ts` imported everywhere; consolidate without behavior regressions; tests.

#### TD-70 - Similarly duplicated UI blocks (see TD-62) and monolith core functions
- **Raw refs:** B24 (core monolith), C25 (already TD-62). This item covers core monolith TD-69? Let's keep TD-70 = core monolith extraction.
- **Severity:** P3 · **Complexity:** complex · **Decision:** no · **Scope:** L
- **Files:** `docx-pdf-engine.ts` 2340 lines (`renderDocxAndPdf` 1716 lines, `buildDocumentBlocks` 418), `html-pdf-engine.ts` 1690 (`buildDocumentHtml` ~1470 with ~980 inline CSS), `studio-orchestrator.ts` 1346 (`generateArtifact` 488, `renderArtifactOutputs` 249), `pptx-engine.ts` 947 (`renderPptxAndPdf` 778), `video-engine.ts` 1018, `template-preview-fixture.ts` 559, `source-ingestor.ts` 531, `template-registry.ts` 515.
- **Evidence:** Single functions own parsing+layout+multiple output formats; orchestrator god-class.
- **Impact:** Review/testability; changes risk regressions; contributes to TD-10.
- **Fix:** Extract per-block/layout renderers behind IR, move CSS to static template, split orchestrator by lifecycle/bundles; sequence after TD-10/TD-40 decisions.

#### TD-71 - Template selection silently falls back / substring keyword misclassification
- **Raw refs:** B27 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `src/core/studio-orchestrator.ts:494-501`, `src/core/templates/template-registry.ts:408-483`
- **Evidence:** Unknown templateId substitutes auto-select; template belonging to different tool used with requested renderer (no toolId check); `getDefaultForTool` falls back to first builtin; keyword `q.includes(t)` matches `ti` inside many words.
- **Impact:** Wrong template silently used.
- **Fix:** Throw localized error for unknown/mismatched ids; keep auto-select only for absent/auto; word-boundary/tokenized matching; tests.

#### TD-72 - Core i18n gaps: locale guessing, PT-only logo query, hardcoded strings
- **Raw refs:** B28 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** M
- **Files:** `src/core/i18n.ts:13,15-32`, `src/core/translate.ts:7-33`, `src/core/media/wikimedia-image.ts:174-193`, `src/core/chat-studio-intent.ts:8-27,31-32`, `src/core/engines/pptx-engine.ts:353`, `src/core/rag/source-ingestor.ts:96,207`
- **Evidence:** `normalizeLocale` prefix-matches (`es*`), only one underscore replace; translate fallback returns PT and catalog spread shadows; no test literal core `tr()` key coverage; logo-query regex Portuguese-only; chat-intent labels PT; PPTX fallback title English `Slide N`; PDF/PPTX locator hardcoded English (overlaps TD-45).
- **Impact:** Mixed-language documents/citations; untranslated new strings slip through.
- **Fix:** Exact/alias locale normalization, test core literal `tr` keys, localize hardcoded strings/locators, locale-aware logo patterns.

#### TD-73 - Template previews run full production renders (Chromium/DOCX/PDF) and cache large SVGs
- **Raw refs:** B29 · **Severity:** P3 · **Complexity:** complex · **Decision:** preview fidelity vs cost · **Scope:** M
- **Files:** `src/core/templates/template-preview-fixture.ts:19-20,448-559`, `src/core/engines/docx-pdf-engine.ts:2210-2232`
- **Evidence:** `renderRealTemplatePreviewPages` calls full render and discards outputs; pptx same; cache Map capped 60 entries but each holds multi-page SVGs with base64 images (hundreds MB potential); cache key hashes full brand kit JSON each call.
- **Impact:** Slow gallery first-open, memory retention.
- **Fix:** Lightweight SVG-IR preview path or rasterize final once; bound cache by total bytes; hash stable inputs.

#### TD-74 - Brand-logo pipeline mishandles formats; PPTX ignores logos
- **Raw refs:** B30 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** M
- **Files:** `src/core/rag/source-ingestor.ts:158-170,216-228`, `src/core/templates/brand-kit.ts:88-120,190-204`, `src/core/engines/docx-pdf-engine.ts:1024-1039`, `src/core/engines/pptx-engine.ts:224-233`, `src/core/studio-orchestrator.ts:37-46,565-584`
- **Evidence:** Non-PNG mime mapped to jpeg (WebP mislabeled/dropped by DOCX/PDF data-URL regex); PPTX never draws logos though `LOGO_CAPABLE_TOOLS` includes pptx and orchestrator fetches logo; fallback picks first non-header media as logo.
- **Impact:** WebP logos/PPTX branding silently lost; wasted network.
- **Fix:** Single logo normalization (magic-byte validate, re-encode PNG when needed), correct mime, render logos in PPTX or remove from capable tools, better fallback detection; tests.

#### TD-75 - Hardcoded limits/timeouts scattered without central config
- **Raw refs:** B31 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** M
- **Files:** source-ingestor:9-12, rag-engine:50-52,99,172, llm-gateway:63,105,117,248-250,331, studio-orchestrator:61,594-597, wikimedia-image:21,48,77,132, source-discovery:100,136, html-pdf-engine:87-92, video-engine:805-810
- **Evidence:** Chunk/retrieval/preview/timeout values literals at call sites; LLM 60s vs transport 130s etc.; no shared config/env overrides/rationale.
- **Impact:** Tuning/incident response requires grep/edit; inconsistent failure modes.
- **Fix:** `core/config.ts` named limits/timeouts, imported; document rationale; tests for boundary config.

#### TD-76 - Autocomplete: one global history across projects/contexts, Tab hijack, ghost alignment
- **Raw refs:** C27 · **Severity:** P3 · **Complexity:** simple · **Decision:** minor history scoping · **Scope:** M
- **Files:** `src/ui/useAutocomplete.tsx:3,40-154,186-208,283-290`, `src/page.tsx:211,228-230,2922-2943,3747-3755,4128-4137,4709-4718`
- **Evidence:** Single `localStorage` key shared across all fields/projects; `syncFromMessages` harvests user chat text everywhere; Tab always prevented to accept ghost breaking focus traversal; ghost aria-hidden no combobox semantics; border offset misalignment; leading-space slice mismatch.
- **Impact:** Cross-context prompt leakage, keyboard trap, visual misalignment.
- **Fix:** Namespace history per project/context/field purpose, accept Tab only at end with focus alternative, add ARIA/listbox semantics, border-box ghost, fix slice offset; tests.

#### TD-77 - Client-side file intake lacks type/size validation (drag/drop/paste bypasses accept)
- **Raw refs:** C29 · **Severity:** P3 · **Complexity:** simple · **Decision:** limits per intake · **Scope:** S
- **Files:** `src/ui/shared/BrandKitModal.tsx:75,88-92`, `src/page.tsx:298-317,1021-1083,1553-1569,2379-2385,2867-2872,2913,2925-2931`, `src/page.tsx:118-125`
- **Evidence:** Brand dropzone ignores accept; chat attachments any file unbounded; source dropzone no accept/limits; `fileToBase64` loads whole file memory.
- **Impact:** UI freezes/OOM and poor backend rejection messages.
- **Fix:** Validate size/type at every intake before base64; translated errors; consider streaming/chunk; tests.

#### TD-78 - Base64 exports decoded with synchronous per-character loops on UI thread
- **Raw refs:** C30 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `src/page.tsx:368-370,412-414,891-893,1494-1496`
- **Evidence:** `atob` + charCodeAt loop on main thread for MP4/audio/download, duplicated x4.
- **Impact:** UI freezes during media preview/download.
- **Fix:** One shared chunked decode helper (or `Uint8Array.from(atob(...))` equivalent with yielding), reuse everywhere; tests.

#### TD-79 - README set content drift across locales; no dev/install/license/version info
- **Raw refs:** D10 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `README.md`, `README.pt-BR.md`, `README.es.md`, `README.fr.md`, `README.de.md`, `README.it.md` (18 lines each), `manifest.json:31-38`
- **Evidence:** en/pt list template tools and study materials; es/fr/de/it shorten feature list; none documents version/license/install/build/test commands/permissions linkage. Permission claims match manifest.
- **Impact:** Store/GitHub readers get inconsistent capabilities; contributors lack setup path.
- **Fix:** Bring all locales to parity, add shared footer (version, MIT license link, LICENCAS_TEMPLATES pointer, `pnpm install/typecheck/test/build`).

#### TD-80 - Dependency hygiene: unused `lucide-react`, dead `@heroicons/react` external, react dual declaration undocumented
- **Raw refs:** D11 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `package.json:33-42`, `build.mjs:25`, `demo/build.mjs:23`, `pnpm-lock.yaml`
- **Evidence:** Zero imports of `lucide-react` or `@heroicons/react`; icons hand-rolled in `src/ui/icons.tsx`; react in devDependencies + peerDependencies legitimate but undocumented; resolved versions current within ranges.
- **Impact:** Install/audit surface for unused package; misleading external could hide future missing import.
- **Fix:** Remove `lucide-react` and update lockfile, remove `@heroicons/react` external, comment/document React dual pattern, add `engines`.

#### TD-81 - Duplicate catalog keys silently shadow; renamed interpolation placeholder
- **Raw refs:** D12 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `src/core/translate.ts:7-12`, `src/locales/catalog.ts:2461,2589,3296`, `tools-catalog.ts:71`, `runtime-catalog.ts:193,354`, `templates-catalog.ts:312,617`, `test/i18n.test.ts:42-51`
- **Evidence:** 4 duplicate keys across catalogs; `'Mapa Mental'` differs case and tools value shadows; letterhead description key has `{{campo}}` renamed to `{{field}}/{{champ}}/{{feld}}` in translations (latent interpolation mismatch); per-catalog completeness test blind to duplicates.
- **Impact:** Editing shadowed copy silently has no effect; future placeholder bug.
- **Fix:** Keep one canonical home per key, add duplicate-key test, keep placeholder consistent or document var-free string.

#### TD-82 - Manifest locale descriptions/tags truncated in es/fr/de/it
- **Raw refs:** D14 · **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `manifest.json:7,9-22,42,54,66,78,90,102`
- **Evidence:** es/fr/de/it descriptions omit academic papers/ABNT/letterhead; 6 tags per locale vs 12 top-level (`slides/workbook/docx/pptx/pdf` missing localized).
- **Impact:** Store search/listing quality varies by language; trust inconsistency for multilingual pitch.
- **Fix:** Align descriptions with en/pt meaning, localize full tag set or trim top-level; contract test for locale parity.

#### TD-83 - Agent-facing docs/demo/main drift (placeholder consolidation)
- **Raw refs:** A19 (demo copy part), D5 (merged TD-64), D10 (merged TD-79). No separate duplicate.
- **Severity:** P3 · **Complexity:** simple · **Decision:** no · **Scope:** S
- **Files:** `demo/demo-chat-guard.ts:11-12`, `demo/page.tsx:318,437`, `src/ui/shared/tool-catalog.ts:19-165,226-235`, `src/core/types.ts:1-18`, `manifest.json:324-342`
- **Evidence:** Copy says 14 formats/models while 17 ToolIds exist; catalog missing `letterhead`, `faq`, `newsletter` though `PAGE_SIZE_CONFIG` has them; appears in multiple copy surfaces/docs.
- **Impact:** Inconsistent user/LLM expectations.
- **Fix:** Canonical tool list source + parity test (ToolId union ↔ manifest enum ↔ catalog ↔ copy); update copy/docs to actual count.

---

## 3. Thread plan (based on this file)

Each thread runs in its own git worktree/branch from `main` (commit containing this file + manifest checkpoint), owns disjoint files, writes focused tests, runs typecheck/focused tests, and commits on its branch. Main agent merges branches into `main`, resolves conflicts, and runs final verification.

| Thread | Main model | Scope | Findings | Owned files (primary) |
| --- | --- | --- | --- | --- |
| **T1 `td-core-security`** | `opencode-go/deepseek-v4.1-flash` (`high`) | Security hardening of ingestion/RAG/templates/media | TD-01, TD-05 (core ingest/template/media/base64/unzip), TD-09, TD-12, TD-13, TD-48 | `src/core/rag/**`, `src/core/templates/custom-template-importer.ts`, `src/core/media/**`, new core util/tests |
| **T2 `td-core-render`** | `opencode-go/deepseek-v4.1-flash` (`high`) | Token validation + escaping across core engines/UI preview builder + CSV injection | TD-02 (core + `template-preview-svg.ts`), TD-05 (brand-kit zip cap), TD-47 | `src/core/templates/brand-kit.ts`, `template-registry.ts`, `src/core/engines/{html-pdf,docx-pdf,pptx,video,study-data}-engine.ts`, `src/ui/shared/template-preview-svg.ts`, tests |
| **T3 `td-core-data`** | `opencode-go/deepseek-v4.1-flash` (`high`) | Orchestrator data integrity/grounding/lifecycle/letterhead | TD-08, TD-11, TD-14, TD-15, TD-46, TD-05 (letterhead/bundle zip/base64 caps) | `src/core/studio-orchestrator.ts`, `src/core/engines/letterhead-engine.ts`, `src/core/engines/podcast-engine.ts`, tests |
| **T4 `td-platform`** | `opencode-go/deepseek-v4.1-flash` (`high`) | Runtime/storage/IPC/manifest/demo contract + demo abuse controls | TD-03, TD-04, TD-06, TD-07, TD-25, TD-27 (temp cleanup), TD-29, TD-30 (bounded/fixed queue), TD-34, TD-35 (manifest prose), TD-82 | `runtime.ts`, `storage-ipc.ts`, `demo/runtime.ts`, `demo/demo-chat-guard.ts`, `demo/manifest.json`, `manifest.json`, `demo/manifest.json` related tests |
| **T5 `td-ui`** | `opencode-go/deepseek-v4.1-flash` (`high`) | UI correctness, security sinks, portals, a11y, lifecycle, error UX, mechanical perf | TD-02 (UI sinks), TD-20, TD-21, TD-22, TD-23, TD-24, TD-29 (UI POST), TD-31 (UI dead code), TD-50, TD-51, TD-52, TD-53, TD-54, TD-55, TD-59, TD-60, TD-66, TD-77, TD-78 | `src/page.tsx`, `src/ui/**` except `src/ui/shared/template-preview-svg.ts`, `src/widget-studio.tsx`, `src/chat-project-bar.tsx`, UI tests |
| **T6 `td-docs-i18n`** | `opencode-go/muse-ember-1.1-free` (`max`) | Docs, licenses, SKILL, READMEs, i18n catalog fixes | TD-17, TD-63, TD-64, TD-79, TD-81 | `LICENSE`, `LICENCAS_TEMPLATES.md`, `SKILL.md`, `README*.md`, `src/locales/*.ts`, `test/i18n.test.ts` |
| **T7 `td-test-ci`** | `opencode-go/muse-ember-1.1-free` (`max`) | Test/CI/build/dependency hygiene | TD-16, TD-32 (build/demo deps partial), TD-33, TD-57 (build minify/log/external), TD-80 | `vitest.config.ts`, `demo/tsconfig.json`, `package.json`/lock, `tsconfig*.json`, `build.mjs`, `demo/build.mjs`, `.github/workflows/ci.yml`, `test/podcast-video-study.test.ts` |

### Thread acceptance rules
- Read `TECHNICAL_DEBT.md` and relevant host docs (`docs/extensions/tools.md`, `storage.md`, `manifest.md` in the MomAI repo) before coding.
- Keep extension boundaries: no host-specific shortcuts, no new cross-extension references, only SDK storage contract, no `document.body` fixed overlays.
- Add regression tests for each fixed finding (new tests can live in `test/`).
- Run `pnpm typecheck` and focused `pnpm test` (use `--testTimeout=90000` if needed until T7 config lands).
- Do not push, do not merge, do not touch files outside ownership unless strictly necessary and documented. Commit all changes on the thread branch with a clear message.
- If a finding is blocked by a product/host decision, implement the safe bounded fix, document the decision in the thread final reply, and leave a note in the report.

---

## 4. Backlog / decision-gated items (not assigned in this round)

These are tracked here so nothing from the raw audit is lost. They remain open after the first thread wave:

- **TD-10** Single PDF rendering source of truth (L, architecture decision).
- **TD-18** UI monolith decomposition (L; depends on UI test harness).
- **TD-19** No-op model/export/alignment controls (product/runtime decision: wire model param or remove controls).
- **TD-26** Centralized host HTTP client/loopback validation (overlaps T1/T3 files; schedule after thread merge).
- **TD-27** Chromium sandbox decision (temp cleanup handled in T4; sandbox fallback product/host decision).
- **TD-28** Permissions capability model reconciliation (host capability decision).
- **TD-30** Durable queue/persistence model (bounded/cleanup partial in T4; durability needs collection schema decision).
- **TD-32** Self-contained packaging/post-package smoke (T7 handles build hygiene only; vendoring packager is a workspace decision).
- **TD-36** Typed SDK shim + demo tsconfig program-wide typing (L; T7 adds demo typecheck config, typing SDK surface remains).
- **TD-37** Full pagination metadata for project lists/export (partial if T3/T4 touch; schedule with bundle work).
- **TD-38** Honest visual QA (product definition of QA promise).
- **TD-39** Full AbortSignal/deadline thread-through + retry classification (L; schedule with gateway/orchestrator owner).
- **TD-40 / TD-41** Strict per-tool slot schemas + string-aware JSON recovery (L).
- **TD-42 / TD-43** RAG hybrid fusion/coverage/FTS escaping/embedding model + indexing job lifecycle (T1 owns security/FTS? T1 only security/caps; full policy backlog).
- **TD-44** Unified ffmpeg runner/failure honesty (video/podcast cross-file).
- **TD-45** Structure-aware XLSX/DOCX ingestion + localized locators.
- **TD-49** Broad test coverage/component harness (each thread adds focused tests; broad suite expansion backlog).
- **TD-56** Chat/autocomplete render performance refactor (depends on state colocation).
- **TD-57** Asset delivery strategy/card image resize/split widget i18n (T7 enables minify; strategy needs asset packaging decision).
- **TD-58** Canonical preview path/removal of duplicate preview implementations.
- **TD-61** Mobile projects navigation design.
- **TD-62 / TD-69 / TD-70** Large duplicated UI/core blocks and monolith extraction.
- **TD-67** Theme token migration for brand/demo exceptions.
- **TD-71 / TD-72 / TD-73 / TD-74 / TD-75 / TD-76** Remaining P3 correctness/i18n/performance/config debt.
- **TD-83** Demo copy tool count alignment (part of canonical tool list).

---

## 5. Verification checklist after merges

1. `pnpm typecheck` (including demo if T7 adds config) passes.
2. `pnpm test` passes with new `vitest.config.ts` (no flaky timeouts; ffmpeg capability handling).
3. Focused regression tests added for security sinks (TD-01/02/05/12/13/47/48), data integrity (TD-08/11/14/15/46), platform contract (TD-03/04/06/07/29/30), UI bugs (TD-20-25,50-60,66,77,78), docs/i18n (TD-17,63,64,79,81), and test/CI (TD-16,33,80).
4. `git log --oneline --graph` shows each thread branch merged; final `git status` clean except intentionally ignored artifacts.
5. Re-read `TECHNICAL_DEBT.md` and update checkboxes/status in the final completion report with concrete test evidence and remaining backlog.
