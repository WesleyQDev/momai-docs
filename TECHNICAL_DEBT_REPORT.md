# MomAI Docs: Technical Debt Audit and Fix Report

- **Date:** 2026-12-15
- **Extension:** `C:\Users\wesle\dev\00 - Momai Extensions\momai-docs` (`momai-docs` v1.2.0, demo v1.1.0)
- **Repository:** `WesleyQDev/momai-docs`, branch `main` (local only; no push performed)
- **Audit source:** [TECHNICAL_DEBT.md](TECHNICAL_DEBT.md)
- **Raw audit reports:** `C:\Users\wesle\AppData\Local\Temp\opencode\momai-docs-debt\audit-{A,B,C,D}.md`

## 1. What was done

1. Four read-only audit subagents (Muse Ember 1.1 default) covered platform/runtime/security, core engines/RAG/LLM/templates, UI/frontend and tests/docs/i18n/dependencies.
2. Findings were consolidated and deduplicated in `TECHNICAL_DEBT.md`: 98 raw findings → 83 tracked IDs (81 active findings after merging duplicates, plus 2 cross-reference placeholders).
3. Existing uncommitted manifest changes were preserved in a checkpoint commit (`59e1cd3`) before starting thread worktrees.
4. Seven isolated worktree threads were created and completed; main-agent model choices followed the requested policy:
   - Complex / decision-heavy / substantial changes: `opencode-go/deepseek-v4.1-flash` with `variant: high`.
   - Simple / mechanical changes: `opencode-go/muse-ember-1.1-free` with `variant: max`.
   - Subagents inside threads kept the default Muse Ember 1.1.
5. All seven branches were merged into local `main` with traceable merge commits and no merge conflicts.
6. Post-merge integration added 29 missing translation keys introduced by the merged fixes (5 locales each) so the new i18n usage-coverage test passes.
7. Verification on merged `main`:
   - `pnpm typecheck` (root, UI, demo programs): **PASS**
   - `pnpm test`: **17 files / 148 tests PASS** (0 failures, 0 timeouts)
   - Working tree clean; no push and no remote sync performed.

## 2. Threads, models, commits and findings

| Thread | Main model | Branch | Commit | Fixed findings | Summary |
| --- | --- | --- | --- | --- | --- |
| [TD T1 core-security](t3-thread://v2/c30b308e-4751-4d07-a100-a7e492a4422e/mcp:e1e8dd32-f61d-4a9d-b5b9-66c188f7ce08) | deepseek-v4.1-flash high | `fix/td-core-security` | `cd83635` | TD-01, TD-05 (core), TD-09, TD-11 (source part), TD-12, TD-13, TD-48 | SSRF URL policy with DNS/redirect/IP/stream caps; bounded zip/base64/HTTP/Wikimedia; chunk pagination/retrieval/truncation metadata; safe `<source_data>` attributes; template path sanitization; reliability domain suffix matching; image refs after write + WebP mime |
| [TD T2 core-render](t3-thread://v2/c30b308e-4751-4d07-a100-a7e492a4422e/mcp:0a348cd0-e3f0-483f-b263-85c17209425b) | deepseek-v4.1-flash high | `fix/td-core-render` | `3af12a8` | TD-02 (core + preview SVG), TD-05 (brand-kit), TD-47 | Token validation/escaping across HTML/CSS/SVG/XML engines and UI preview builder; brand-kit archive/logo bounds; CSV/Anki formula injection neutralization |
| [TD T3 core-data](t3-thread://v2/c30b308e-4751-4d07-a100-a7e492a4422e/mcp:9c89c327-f457-4c16-97ae-dfc33239f853) | deepseek-v4.1-flash high | `fix/td-core-data` | `df40110` | TD-08, TD-11, TD-14, TD-15, TD-46, TD-05 (letterhead/bundle) | Bundle v2 round-trip + v1 compatibility; citation reconciliation/refine refresh; `sources_only` fails instead of downgrading; delete cascade/TTS cache cap/dedup/onboarding; letterhead AcroForm flattening + DOCX split runs + geometric safe zones |
| [TD T4 platform](t3-thread://v2/c30b308e-4751-4d07-a100-a7e492a4422e/mcp:561a0f64-837d-4f62-aeef-6a0f6161b22e) | deepseek-v4.1-flash high | `fix/td-platform` | `80b105a` | TD-03, TD-04, TD-06, TD-07, TD-25 (contract), TD-27 (temp cleanup), TD-29, TD-30 (partial), TD-34, TD-35, TD-82 | Host session-files storage with migration/realpath containment/fail-fast; manifest/runtime schema alignment + `POST /artifacts`; demo `uiOnly` contract tests; shared worker bootstrap; bounded queue/cache; serialized demo generation/instruction cap; manifest locale parity |
| [TD T5 ui](t3-thread://v2/c30b308e-4751-4d07-a100-a7e492a4422e/mcp:5fa692ba-9d94-459d-96ab-aeacf4019a9e) | deepseek-v4.1-flash high | `fix/td-ui` | `316dca2` | TD-02 (UI sinks), TD-20, TD-21, TD-22, TD-23, TD-24, TD-29 (UI), TD-31 (UI), TD-50, TD-51, TD-52, TD-53, TD-54, TD-55, TD-59, TD-60, TD-66, TD-77, TD-78 | SVG sanitizer at `dangerouslySetInnerHTML`; portals via `overlayRoot`; modal shell/focus/Escape; keyboard-operable controls/labels/aria; jobs/poll/cancel lifecycle + per-request tracking; chat persistence; error handling/confirmations/races/memoization/error boundary; Google Fonts removed; client intake validation; chunked base64; dead code removal |
| [TD T6 docs-i18n](t3-thread://v2/c30b308e-4751-4d07-a100-a7e492a4422e/mcp:d30fd863-77a8-4727-9d81-82e2990c658e) | muse-ember-1.1-free max | `fix/td-docs-i18n` | `26139fe` | TD-17, TD-63, TD-64, TD-79, TD-81 | MIT LICENSE; license/attribution incl. MPL-2.0 resvg, fonts, template count reality; 21 missing i18n keys; duplicate keys/placeholder cleanup; SKILL.md toolIds/rules; README parity/footer |
| [TD T7 test-ci](t3-thread://v2/c30b308e-4751-4d07-a100-a7e492a4422e/mcp:49bf0957-d012-4b36-9162-3a6150bccc20) | muse-ember-1.1-free max | `fix/td-test-ci` | `db25be0` | TD-16, TD-32 (partial), TD-33, TD-57 (partial), TD-80 | vitest config/timeouts; ffmpeg capability skip; demo tsconfig/typecheck; CI workflow; engines; lucide removal/lockfile; minify/treeShaking; build externals/log cleanup; React dual-declaration note |

- Merge commits: `afa7114` (T4), `e250f47` (T1), `4e5fdef` (T2), `4d21b33` (T3), `c6e6909` (T5), `57d5ad9` (T6), `03c263f` (T7).
- Integration commit: `e4efbd7` (missing merged i18n keys for core/UI strings).

## 3. Impact by area

### Security
- Closed the SSRF bypass class for user/LLM-supplied URLs (DNS resolution, private/link-local/metadata/CGNAT/IPv4 encodings/IPv6 mapped, manual redirect revalidation, streamed byte caps, Wikimedia allowlist, discovery URL validation).
- Closed stored XSS/CSS injection through brand-kit/template tokens: validated tokens at persistence/apply boundaries, escaped all CSS/SVG/XML/attribute sinks in engines and preview builder, and added a UI sanitizer before every `dangerouslySetInnerHTML`.
- Bounded untrusted inputs across zip archives, base64 payloads, HTTP bodies and media downloads (zip-bomb/OOM surface).
- Removed path traversal in custom-template storage; escaped prompt wrapper attributes; neutralized CSV/TSV formula injection; anchored source reliability scoring to registrable domains.

### Data integrity and grounding
- Project bundles now round-trip (v2 includes chunks/versions/brand kit with id remapping; legacy v1 accepted); invalid schemas rejected.
- Citations are reconciled against retrieved chunks and refreshed on refine; empty LLM citations no longer erase retrieved references.
- `sources_only` no longer silently downgrades to general knowledge when retrieval is empty.
- Project deletion cascades files/rows/versions/brand kits; duplicate ingestion is checked before costly side effects; onboarding flag is success-gated; TTS cache is scoped/TTL/capped; chunk deletion/retrieval no longer silently loses tails.
- Letterhead filling now preserves PDF form values and handles DOCX placeholders split across runs.

### Platform and contract
- Single documented storage layout under host-injected storage dir with migration, realpath containment and fail-fast behavior.
- Manifest/runtime/UI contract alignment with compatibility aliases, real `uiOnly` schemas, `POST /artifacts` mutations, and contract tests for main+demo; demo `uiOnly` invariant restored and test suite green.
- Shared worker bootstrap removes import side effects and divergent dead IPC protocols.
- Bounded/instrumented runtime queue/cache, safer temp export handling, serialized demo generation and input caps, manifest locale/storage description accuracy.

### UI/UX and accessibility
- Modals now portal to the host overlay root, have dialog semantics, focus trap/return and topmost Escape handling.
- Mouse-only dropzones/rows/title/cells converted to keyboard-operable controls; labels, `aria-label`s and focus-visible styles added.
- Fixed stale job subscription closure, leaked/competing polling intervals, cancel behavior, per-request active-generation tracking, stale chat persistence, cross-project optimistic race, silent error handlers, destructive action confirmations, and error boundary/expandable error banner.
- Removed runtime Google Fonts import, replaced raw/coupled strings, validated client file intake, replaced synchronous base64 decode loops, memoized preview rendering, and removed dead components/state/modal branches.

### Docs, i18n, tests, CI and build
- Added MIT LICENSE and corrected attribution (MPL-2.0 resvg notice, fonts, template counts).
- All literal UI/core translation keys now exist across 6 locales; duplicate catalog keys removed; tests guard literal key usage, duplicate keys and SKILL.md manifest coverage.
- READMEs aligned across 6 locales with shared version/license/dev-command footer; SKILL.md now lists all toolIds and destructive/custom-template/async rules.
- Test suite is green with explicit 90s timeouts and capability-aware ffmpeg tests; demo code participates in typecheck; GitHub Actions CI added; Node engine pinned; dead dependency/external removed with lockfile updated; build minification/tree-shaking aligned with demo.

## 4. Verification evidence (merged main)

| Command | Observed result |
| --- | --- |
| `pnpm typecheck` | PASS — root, UI and demo TypeScript programs |
| `pnpm test` | PASS — 17 test files, 148 tests passed (including new core security, render security, core data integrity, storage IPC, manifest contract, platform runtime, UI helpers, skill docs and expanded demo/i18n tests) |

Environment note: local PNPM is 12.29.0; its dependency verification step still emits `ERR_PNPM_IGNORED_BUILDS` for unapproved `esbuild` build scripts when it tries an automatic reinstall. This existed in the baseline environment and does not stop `pnpm typecheck`/`pnpm test` here; CI uses pnpm 9 with frozen install. No new tooling config was added for this machine-specific approval prompt.

## 5. Remaining backlog (not fixed in this round)

Tracked in `TECHNICAL_DEBT.md` section 4, mainly architectural or product/host-decision items:
- Single PDF rendering source of truth / deleting the discarded manual pdf-lib engine (TD-10).
- `src/page.tsx` monolithic decomposition (TD-18) and broad core-engine monolith refactors (TD-70).
- No-op model/export/alignment controls requiring product/runtime decision (TD-19).
- Full typed SDK shim (TD-36), centralized host HTTP client (TD-26), permissions capability reconciliation (TD-28), durable job persistence (TD-30 full), packaging self-containment/post-package smoke (TD-32 full).
- Honest visual QA (TD-38), full AbortSignal/deadline + retry classification (TD-39), strict per-tool slot schemas (TD-40), string-aware JSON recovery (TD-41), RAG retrieval policy/indexing lifecycle (TD-42/TD-43), unified ffmpeg failure honesty (TD-44), structure-aware XLSX/DOCX ingestion (TD-45), broad UI/core performance and viewport work (TD-56/TD-61/TD-62), canonical preview consolidation (TD-58), remaining P3 theming/config/autocomplete/template-selection/core-i18n items.

None of these block the merged fixes; they remain documented with evidence, severity, suggested fix and decision status in `TECHNICAL_DEBT.md`.
