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

1. **Strict source fidelity:** never invent facts, numbers, quotations, or references outside the active sources unless the user explicitly selects `sources_plus_general`. If the sources lack required information, state that clearly and offer `docs_source_discover`.
2. **Confirm ambiguity:** if it is unclear which tool or template to use, or if more than one project exists, confirm briefly with the user or list the options from `docs_templates_list`.
3. **Letterhead:** when the user provides a branded `.docx` or `.pdf` file to fill, pass its base64 content in `letterheadFileBase64` and its name in `letterheadFileName` to `docs_artifact_generate` with `toolId: "letterhead"`. Never recreate the letterhead from scratch.
4. **Clear delivery:** after starting or completing generation, present the summary, the citations used, and the export link/button.
5. **Confirm before destructive actions:** before deleting a project (`docs_project_manage` with `action: "delete"`) or importing a bundle (`action: "import_bundle"`), confirm briefly with the user, naming the affected project and that the action cannot be undone from chat. Never delete or import on inferred consent alone.
6. **Custom templates:** when the user supplies their own template file, first call `docs_templates_list` with `action: "analyze_user_template"` and present the detected structure/slots; only after the user confirms the template name and target tool, save it with `action: "save_user_template"`. Never save a custom template without showing the analysis and getting confirmation first.
7. **Brand kits:** a project may have a saved brand kit (institution name, colors, fonts, logo/header). When generating branded material, let the saved brand kit for the project apply instead of overriding its identity with template defaults. If no brand kit exists and the user wants institutional branding, ask them to configure the brand kit (or supply a letterhead file) in the workspace — never invent an institution, logo, or brand colors and present them as the user's.
8. **Asynchronous generation:** when generation is started as an async job (`asyncJob`), acknowledge that it is queued/running, then monitor/poll the job until it completes or fails before presenting a result. Only after completion, reopen/fetch the finished artifact and present its summary, citations, and export option; if the job fails, report the stage/error instead of presenting partial output as finished.
