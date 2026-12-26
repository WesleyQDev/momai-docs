# MomAI Docs

Studio for creating documents, presentations, podcasts, and explainer videos **fully grounded in project sources**, with a library of professional templates and letterhead filling.

## When to use these tools

Use `momai-docs` when the user asks to:
- Create or manage a source project/notebook (`docs_project_manage`)
- Add files, web links, YouTube videos, text, or discover sources on a topic (`docs_source_add`, `docs_source_discover`)
- Query or synthesize information using only project sources (`docs_source_query`)
- List available tools or templates (`docs_templates_list`)
- Generate an official letter/formal letter, study guide, ABNT paper, completed letterhead, PowerPoint presentation (PPTX), audio podcast, MP4 explainer video, executive report, flashcards/quiz, mind map/timeline, résumé/CV, lesson plan, meeting minutes, contract, FAQ, newsletter, or XLSX spreadsheet (`docs_artifact_generate`). The `toolId` values accepted by `docs_artifact_generate` are: `oficio`, `apostila`, `abnt`, `letterhead`, `pptx`, `podcast`, `video`, `report`, `flashcards`, `mindmap`, `xlsx`, `resume`, `lesson_plan`, `meeting_minutes`, `contract`, `faq`, `newsletter`
- Refine, adjust, or revert a version of generated material (`docs_artifact_refine`)
- Export a finished artifact (`docs_artifact_export`)

## Golden rules

1. **Strict source fidelity:** never invent facts, numbers, quotes, or references outside active sources unless `sources_plus_general` is selected. If sources lack data, say so and offer `docs_source_discover`.
2. **Confirm ambiguity:** if tool, template, or project is unclear, confirm briefly or call `docs_templates_list`.
3. **Letterhead:** for a branded `.docx`/`.pdf` to fill, pass `letterheadFileBase64` and `letterheadFileName` to `docs_artifact_generate` (`toolId: "letterhead"`). Never recreate it from scratch.
4. **Clear delivery:** after generation, present summary, citations, and export link/button.
5. **Confirm destructive actions:** before `docs_project_manage` `delete` or `import_bundle`, confirm naming the project and that it cannot be undone from chat.
6. **Custom templates:** run `docs_templates_list` with `action: "analyze_user_template"` and show detected structure/slots; only save (`save_user_template`) after user confirmation.
7. **Brand kits:** let the project's saved brand kit apply instead of template defaults. If absent and branding is requested, ask the user to configure it; never invent brand identity.
8. **Async generation:** when `asyncJob` returns queued/running, poll until done or failed before presenting results. On failure, report stage/error.
9. **Spreadsheets (`xlsx`) & honest fallback:** `toolId: "xlsx"` supports up to 12 sheets, title banners, KPI cards, colors/fonts/sizes (`themeOverrides`, cell `style`), borders, alignments, number formats (`currency_brl`, `currency_usd`, `currency_eur`, `percent`, `integer`, `decimal`, `date`, custom codes), formulas with cached values, live conditional formatting (`signColors`, `cellIs`, `colorScale`, `dataBar`, `containsText`), multi-column `summaryRows`, merges, autoFilter, freeze panes, and tab colors. Use `docs_artifact_refine` to adjust them. It does NOT support native embedded charts, pivot tables, VBA macros, or external workbook links: if needed, state this clearly and use a code/script tool if available.
