# Paper PDF Translator (DSH plugin)

A persistent DeepSeek Harness Web UI plugin for translating academic papers from PDF while keeping
**formulas, figures and tables** intact. It also provides a **material library** with a per-document
**workspace** (files, complete outputs, Word preview), a full-height **console app shell** (in-page paper
viewer + collapsible bookmark sidebar), an optional independent **workbench window** for reading
with the same **continuous structured dual-pane view** (two independently scrolling paper columns —
source on the left, translation on the right — that keep the original headings/font sizes/indents/
lists/figures, highlight the same sentence pair on both sides on hover, and never auto-align or
auto-scroll), **document-scoped margin notes where every note
node is a real DSH session** (one-line summary titles refreshed after each successful turn, bounded
**original-article access** with four scope-local `article_*` tools, **multi-file attachments**, clickable
`[[block:…]]` / `[ev:…]` / `[[file:…]]` / `[[note:…]]` references, per-turn **task-briefing** rendering — current
action / next step / one-line approach plus a default-collapsed process-event dropdown, no full
chain-of-thought — a plan/Todo dock above the composer, `present` file cards
and a self-growing composer), a **runtime skill dock** with multi-select per-turn workflow-skill injection
(`skills[]`, full text, no character budget), a **visual document-graph tab plus an in-graph console and a pop-out graph window** (whole-graph layout,
node/edge inspector, traversal, **create node/edge**, natural-language relation labels) backed by **host-authoritative tombstone mutations** (soft delete /
restore / remove edge / reparent / prune-keep) with an **append-only, audit-before-save mutation journal**, and a shared **public
evidence tree**: reading and translating are
decoupled, and every paper can be opened on its own before a job exists. The Harness page is the console
(library, translation options, job queue, skill dock, workspace settings); on Desktop the optional
workbench opens as a system-browser window, on the web as a same-origin popup. The console and the optional
workbench stay on the same paper through the Host's process-local active view. The repository ships a
GitHub Actions CI matrix and a tagged-release publish workflow (see *Development, tests and CI*).

Package documentation is indexed in `docs/README.md` (the environment contract is
`docs/ENVIRONMENT.md`); workflow-level development records (coordination, verification evidence, decision
records) live in the development workspace's own `docs/` tree and are not shipped in the package.

## Install / 安装

Current release: **1.10.0**. Install with the DSH CLI:

```bash
dsh plugin --profile <name> add @page996/dsh-paper-translator
```

The package is published in the `@page996` scope as `@page996/dsh-paper-translator`. The unscoped npm name
`dsh-paper-translator` is already used by another author, so the scoped name is canonical and may change in
a future release.
包名：`@page996/dsh-paper-translator`（当前版本 1.10.0）。无 scope 的 `dsh-paper-translator` 已被其他作者占用，
因此本包以 `@page996` scope 发布，未来可能改名。

Requires DSH >= 0.2.2-rc.5. 首次运行 / First run:

1. Open the plugin page / 打开插件页面。
2. Switch to the **Environment / 环境** tab in the sidebar / 切换到侧边栏的「环境」标签页。
3. The dependency check runs automatically; install missing items there /
   自检自动运行，在页面里安装缺失项。
4. Ready to translate / 完成即可开始翻译。

The plugin needs no machine-specific paths: the Python interpreter, the browser and
the workspace are auto-detected. See `docs/ENVIRONMENT.md` for the checked
dependencies, the install target and the optional overrides.

## What it does

1. **Formula-aware extraction** — PyMuPDF extracts per-page text geometry, merges paragraphs in
   reading order, detects display equations from math fonts/geometry with a two-tier font classification
   (strong math evidence first; TeX Gyre / Latin Modern / STIX Two Text families are protected as text
   faces), records page rotation and intrinsic crop orientation, and emits ASCII-only LaTeX validated
   with KaTeX. It also emits an additive per-block **reading style** (size ratio, weight, italic, align,
   first-line/left indent, line height, paragraph spacing, list kind/marker) plus `source.bodySize` /
   `source.bodyLeading`, which the host turns into ReaderModelV2 (never changing block order/text/kind).
   Every figure/table is cropped once at ~300 dpi (figure crops are the union of vector
   artwork above their caption; table crops widen to the detected table rules, both keep the original
   pixels only); no OCR is used and the text layer stays the primary extraction path (vision is used for
   display-equation rebuild and page QA, see 5 and 13).
2. **Original assets fixed by index** — figure/table crops are copied to
   `assets/locked/asset-NNN-*.png` and indexed in `assets/manifest.json`
   (`index, id, kind, bbox, width, height, orientation, rotation, sha256`). The renderer inserts the
   untouched original by `asset_index`; tables are **never rebuilt** from translated cells.
3. **Terminology validation with web search (glossary v2)** — a deep-read pass over the title/abstract/
   headings/opening paragraphs lets the model decide the key terms and their count (`maxTerms: 0`
   default; a 4–64 value is only a soft cap for compatibility); each term gets exactly **one**
   `ctx.web.search` query, a refiner reconciles the evidence, and items carry
   `term / translation / domain / definition / usage / sources[{title,url}]` (source titles are cleaned
   to plain text; the appendix and UI show exactly these six columns). Confidence and status
   badges are no longer produced or displayed (`health.glossaryApi` publishes the contract).
4. **Translation with integrity audit** — block-by-block translation with the verified glossary; blocks
   are batched at about 6000 chars / 8 blocks with concurrency 5. A failed or incomplete batch is retried
   by splitting it down to single blocks with a larger output budget and a bounded request budget
   (`max(2, 2×blocks)`); only blocks that still fail keep their source text, each with an honest warning.
   Formulas, citations, numbers and URLs are protected behind placeholders; a translation that loses a
   placeholder is retried and, if it still fails, falls back to the source block so math is never
   silently destroyed. After the text batches every block that passes the shared
   `isProseTranslatableBlock` predicate is audited (empty / still the English source / still a
   `\(\mathrm{...}\)` prose wrapper / no target-language characters for CJK targets); pseudo-code lines,
   figure/table legend rows, pure math fragments and non-prose extraction residues (link/DOI/arXiv lines,
   author/affiliation lines, reference-entry author lists and continuations, table-cell/numeric dumps and
   model-label rows) are verbatim-like and never counted as untranslated, while normal paragraphs and
   word-shaped headings (section-numbered short titles, ALL-CAPS section titles, colon/comma titles,
   version-labelled titles such as `B.3.3. 800K Supervised Data`) stay countable; among heading-like text
   only pure abbreviation clusters (`NSP MNLI NER`, `NLI`) and numeric model/dataset label rows stay
   excluded. Failed blocks get one retranslation round; a block only
   counts as repaired when the second audit confirms it, so `untranslated_initial/repaired/remaining`
   satisfy `repaired + remaining == initial`. The remaining ids are published as `untranslated` so the UI
   shows an honest marker.
5. **Inline math repair + vision display-equation rebuild** — inline fragments are repaired in a
   dedicated low-budget pass. By default (`equationRepair: "vision"`) every display equation is rebuilt
   from its page crop by the vision model in batches of ≤4 crops per request, low reasoning, one main
   pass, with a single-crop degradation retry and a deterministic extractor fallback (model LaTeX is
   normalised with `normalizeVisionLatex` before KaTeX/structure validation); crops classified
   as prose are demoted to text and translated. If neither vision nor the deterministic extractor yields
   KaTeX-valid LaTeX but the original crop exists, the renderer keeps that crop as a last-resort
   `image_fallback` (quality gate `warn`, auditable in `vision-equations.json`/`qa-report.json`/job
   result). `all` is a backwards-compatible alias, `auto` keeps the
   deterministic-only time saver, `text` is the explicit legacy text-reconstruction experiment.
6. **Rebuild → LaTeX → PDF** — the Python renderer emits a self-contained print HTML with job-local
   KaTeX and original crops; **headless Chromium** prints it to `translated.pdf` (real vector formulas,
   not look-alike Unicode). Web preview, Markdown and audit metadata are produced as well.
7. **Console app shell + material library + document workspace** — the Harness page is a full-height app
   shell: topbar, the in-page paper viewer (primary reading surface, fills the remaining height) and a
   collapsible right bookmark sidebar with 素材库 / 翻译选项 / 任务与队列 / 技能坞 tabs. The page itself
   never scrolls; the sidebar opens/closes with a 240ms transition, gives way in focus mode, is resizable
   (280–880 px, ≤80vw, default 420, double-click/Home resets, persisted in localStorage `pt.sidebar.*`)
   and becomes an overlay drawer below 900px. The in-page viewer splits source PDF and translation/progress
   with a draggable `.pt-split` divider (source 20–80%, default 68%, persisted in `pt.splitRatio`). The
   “new tab” button was removed (only the embedded preview iframe remains). The material store is
   independent from the job queue: nested folders, PDF/Word upload, import of workspace files,
   rename/move/remove, and source streams. Every document gets a host-managed workspace
   (`<docsRoot>/<docId>/{source,work,output,notes,graph,evidence}`) with a file API (list/upload/
   mkdir/delete/content with Range) — listing is open, but mutations of the plugin-managed bookkeeping
   trees (`notes/`, `graph/`, `evidence/`) require a one-shot user approval minted from the file-approvals
   route and replayed with `X-PT-Approval` — complete-output aggregation from finished jobs, and optional
   read-only Word/Office preview. A single document click opens the in-page viewer without creating a job;
   the explicit “在工作台窗口打开” menu item or the topbar “工作台窗口 / 写随笔” buttons open the standalone
   window exactly once. DSH Desktop routes http(s) `window.open` through the desktop shell to the system
   browser and returns null, so the plugin makes one call and treats null as success (no retry, no false
   “popup blocked”, no in-page fallback); plain web profiles keep one popup attempt and only a blocked
   popup falls back in-page. New translations can be
   started explicitly per document; reading other papers is never blocked by a running job. The console job
   queue can cancel the running job and delete a finished job's record + folder (outputs already aggregated
   into the document workspace are kept); library upload accepts PDF and Word files.
8. **Continuous structured bilingual reading (ReaderModelV2)** — a host-built **ReaderModelV2**
   (`GET /api/jobs/<id>/reader`, `version:2`) combines the extraction blocks (with a per-block reading
   style), the translations, the asset manifest and the deterministic sentence alignment (alignment v2:
   global sentence ids, 1:1/1:N/N:M/unpaired pairs, generator `compare-v2.4`) into one reading model:
   front-matter blocks (title/authors/abstract, synthesized when missing), document-ordered blocks with
   `kind`/`level`/`number`, `source`/`target`, a required 11-field `style` (size/weight/italic/align/
   first-indent/left-indent/line-height/space-before/space-after/list kind/marker), sentence/pair ids, and
   the kind-specific figure/table/equation/code/footnote payloads. The host only maps the alignment
   sentences/pairs onto blocks — it never re-splits text and never returns HTML. The shared renderer
   (`assets/doc-reader.js` + `doc-reader.css`, `window.PTDocReader`) renders the model as **two continuous
   paper columns** (source left, translation right) in the workbench window (no iframe) and in
   `reader.html`: each column is an independent `overflow:auto` scroller, there is **no scroll syncing, no
   auto-alignment and no auto-scroll**, and hovering a sentence span marks the same pair on both sides
   (possibly off-screen) instead of scrolling. Document structure is restored from the per-block style —
   heading hierarchy, font sizes, first-line/left indents, line height, paragraph spacing, list markers,
   figures/tables/equations/code/footnotes/references in document order — with the same list marker on
   both sides and the original figure/table crops (tables are never rebuilt). Reading typography uses one
   canonical serif stack (Latin faces first, then the installed Regular `"Noto Serif SC"` CJK face and its
   fallbacks; the legacy heavy-only Source Han serif and the partial-coverage STSong are no longer stack
   entries), and CJK blocks get a 1.42×font-size line-height floor while non-CJK blocks keep the extracted
   line height. Clicking a span marks the
   pair active on both sides without scrolling; single-column mode (translation only), a draggable splitter
   (20–80%, double-click/Home resets 50%, persisted as `pt.compareSplit` in the workbench and
   `pt.readerSplit` in `reader.html`), independent 60–240% zoom in the workbench (80–160% in the reader),
   and explicit “untranslated” markers without phantom pairs. Long documents render lazily in 24-block
   segments per column (first three segments eager, the rest via each column's own IntersectionObserver
   with estimated placeholders); formulas hydrate near the viewport, a KaTeX failure or a prose
   `\mathrm{...}` renders a `[公式]` badge instead of raw LaTeX, and `beforeprint` renders/hydrates
   everything (side-by-side print paging is still browser-limited, see Known limitations). Both surfaces
   accept only `version===2` data: a v1 payload shows a readable “outdated reader data” state in
   `reader.html`, and the workbench falls back to the `reader.html` iframe for 404/409/v1/mount failures.
   Both open only for a completed, readable job — a running job shows stage/progress instead of a
   half-finished reader.
9. **Real-session margin notes (document-scoped)** — the workbench right sidebar has 文件/随笔/图/证据/技能 tabs; every
   note node (root or child) is backed by its **own real DSH session** (standard agent preset with its
   base tools incl. web_search/write/pwsh plus 9 agent-scoped document tools — 2 graph, 3 evidence and
   4 article — workspace sandbox, usage, approval fixed to `never`, official resume; sessions are read passively through the Host
   `state()`/`events()` history API, with `inspect()` only as a legacy fallback). Notes stream over NDJSON
   (`skill-context`, `graph-context` `{bytes,truncated}`, `article-context` `{bytes,truncated,blockIds,pages}`,
   `edge-context` `{bytes,truncated,chars,source}`, `attachments-context` `{bytes,count,truncated}`,
   `session`, `accepted`, `turn-start`, `todo-write`, `request-header`
   (first turn, and again with `reason:'change'` when the tool set changes), `text-delta`/`reasoning-delta`,
   `assistant-final` (one per assistant step carrying text), `tool-call`/`tool-result`, `turn-end`,
   `citations`, `naming` (after a successful turn, before `done`), `error`,
   `done` `{result, graphSync:{ok,attempts,error?|skipped?}, naming}`) and the history
   transcript exposes `user`/`assistant`/`tool-call`/`tool`/`todo`/`turn-end` roles.
   The conversation is rendered as **one task-briefing card per turn**, using the same card construct for
   the live stream and the rebuilt history transcript: status icon + fixed “Task briefing” label + current
   action/status + `elapsed · steps` + a “Steps N” toggle; a one-line approach line (live only — the first
   line of the last reasoning paragraph, ≤120 chars; the full chain-of-thought is never rendered) and,
   while running, the next pending plan step. Tool calls/results, todo-plan snapshots (deduplicated) and
   error frames merge into a **default-collapsed** process dropdown (one row per tool call; call and result
   share the row; failures are red, protocol frames session/accepted/turn-start/user-message/
   request-header/graph-context/article-context/edge-context/attachments-context/done/usage are hidden); only failed/interrupted/timed-out/output-limit
   turns auto-expand it. The live card sits above the composer (`#wb-notes-run-status`) and moves into the
   chat log before the turn's first reply when the turn ends; completed/stopped turns with no events and no
   plan leave no card, and history turns (no reasoning in the transcript) have no approach line. The
   `skill-context` block is a one-line expandable chip, `text-delta`/`assistant-final` is the visible reply
   (clickable citations and reference chips), and `present` renders “this turn's files” cards (basename +
   description; clicking opens an in-window preview for images/PDF/text/HTML and a download link for other
   types; more than 4 cards collapse). A **Todo dock above the composer** shows the latest
   `todo-write` plan (pending ○ / in progress ◐ / completed ✓, counts, default expanded, cleared at each
   turn start and kept after the turn ends). The composer starts at two rows and grows with its content up
   to `min(40vh, 360px)`, then scrolls internally without truncating the value. The note composer has a
   对话/代码 mode switch (chat/code, remembered per note) and, in code mode, a **multi-select workflow-skill
   picker** (`window.PTSkillPicker`, including a “＋ 新建技能…” entry that switches to the skill tab's
   create form) persisted per note as `pt.noteSkills.<noteId>` (JSON `null` = auto/all enabled, `[]` = no
   workflow skill, `[ids]` = explicit subset; the legacy `pt.noteSkill.<noteId>` string is read as a
   one-item selection). The request body is `{text, mode, skills?}`; base skills are injected every turn in
   full and workflow skills only in code mode, and the exact injected block is shown as an expandable
   `skill-context` chip.
   Note titles stay short and readable: an omitted/blank title is derived from the seed (root) or edge
   payload (child) as the first 40 single-line characters (else `新随笔`/`随笔节点`) and `titleSource` is
   stored (`manual|seed|message|default|summary`); the first real user message gives a still-auto node a
   provisional title (`titleSource:'message'`), and after **every successful turn** the Host renames the
   node with a one-line task summary (`titleSource:'summary'`, one bounded model call with a deterministic
   fallback; the `naming` NDJSON frame and `done.naming` report `llm|fallback|unchanged`). Manual titles
   are never overwritten. Legacy placeholder titles (`随笔 <time>`/`新随笔`/`随笔节点` with no
   `titleSource`) are lazily migrated when the notes list/detail is read (atomic write-back, best-effort
   graph sync, idempotent); renaming through a GraphPatch `updateNode {title}` writes the note JSON title
   too, so the graph tab and the note list agree (G11 fixed). Sentence selections from the reader become a
   selection chip and five right-click actions (write note / quick mark / ask AI / add to current note /
   start note with selection); edge payloads and seeds are persisted at creation, and **quick-mark does not
   send a message**. The creation-time selection/seed is injected honestly on **every turn** as an explicit
   `[edge-context]` block (source `seed` preferred over `edge.payload`, `引用:`/`句对:`/`页:`/`文本:` lines,
   total UTF-8 ≤4000 bytes including header/markers, code-point-safe clipping ending in
   `\n…[truncated N bytes]`, NDJSON `edge-context {bytes,truncated,chars,source}` before `session`,
   transcript strips the prefix); the first real injection records the additive note JSON
   `edgeInjection {at,bytes,truncated,chars,source}` (idempotent, never overwritten, exposed by the notes
   list/detail; a node without quote/text emits no block and keeps `null`). The parent-chain block inside
   `[graph-context]` prints an edge's relationship label first (`关系: <label>`) and then the
   500-character `边传递:` delta when one exists. The workbench UI no longer sends an explicit note title, so the host
   derives it from the seed/edge and refreshes it after each successful turn.
   **Original-article access.** Every note turn also injects a bounded `[article-context]` block (≤2200
   UTF-8 bytes: document title, page/block counts, this node's source block/page/match, a clipped source
   excerpt plus its translation excerpt, and a tool hint) built from the newest completed translation's
   ReaderModelV2; an untranslated document simply gets no block. The same article is reachable on demand
   through four scope-local agent tools — `article_segment` (this node's slice: source + target),
   `article_read` (blocks by `blockId`/`page`/0-based `from`, ≤20 per call with `next.blockId`),
   `article_search` (case/whitespace-insensitive on source and target, returns block/page/sentence ids) and
   `article_outline` (headings) — and every one answers `{ok:false, reason:'article-not-ready'}` instead of
   throwing when the article is not ready. The read-only routes are
   `GET /api/library/documents/<docId>/article` (outline; `article:null` + `reason:'article-not-ready'`
   when untranslated) and `GET …/article/segment?noteId=` (this node's seed-resolved slice).
   **Multi-file input.** The note composer has an attach button and accepts drag-and-dropped files; up to
   20 files per note root are uploaded to the root session's `attachments/` directory through
   `GET/POST/DELETE /api/library/documents/<docId>/notes/<noteId>/attachments` (raw bytes,
   `?name=<urlencoded>`, ≤ `maxUploadBytes` per file, same-name overwrite) and the next turn injects a
   bounded `[attachments-context]` block (≤1200 bytes: names, sizes and absolute paths inside the session
   cwd plus a “use the file tools” hint). The user message text is never rewritten.
   **Reference chips.** Assistant text is tokenized into safe DOM: plain http(s) links and markdown links
   open in a new tab; `[ev:<id>]` opens the evidence entry; `[[block:<blockId>]]` jumps the compare view
   to that block (`PTCompare.focusBlock`); `[[file:<path>]]` opens the file preview;
   `[[note:<noteId>]]` switches to that note.
   A note can be tombstoned by a graph deletion: tombstoned notes are hidden from the notes list/tree by default
   (`includeDeleted=1` returns them), accept no new messages (HTTP 409 `note/deleted`) and accept no child
   creation (409 `note/parent-deleted`); restore clears the tombstone. Note JSON writes are serialized per
   logical note (the whole read→modify→write runs in that note's transaction queue, atomic tmp+rename with
   bounded transient-`EPERM`/`EBUSY`/`EACCES` retries, different notes stay parallel; cross-process writers
   remain a theoretical gap). Note sessions are only ever
   **archived/unarchived** through the Host-native `workspaceController` (reversible, optional
   `stopActivity`, **never hard-deleted and never removed from the Host session log**; `GET …/session`
   reports `archived:true|false|null`), and archive/unarchive is audited. The notes list (roots+nodes) and detail note also carry a derived `archived:boolean` (one Host archive-set read per request, missing registry reads `false`, never written to note JSON) which drives the graph's “归” badge. Sessions are
   visible in Harness and “open in Harness” returns the Host
   origin (deep link is gated). The legacy job-scoped notes UI in `reader.html` remains for compatibility;
   the runtime skill store also feeds that legacy code chat.
10. **Document graph (host-authoritative)** — `lib/graph.js` keeps
    `<doc>/graph/graph.json` plus `.bak` and content-addressed `snapshots/<sha256>.json`: nodes with
    workScene (objective/selection/artifacts/last result) plus `snapshotSignature`/`snapshotIds`, and edges
    carrying base/child snapshots, the **payload intended for the child at edge creation** (the readable
    selection semantics are injected explicitly through `[edge-context]`; `[graph-context]` prints the
    edge's `关系: <label>` first and then the 500-char `边传递:` digest when present; >8000-char payloads
    are stored as `{truncated,preview}`), an additive single-line `label` (≤200 code points, default `''`;
    old graphs read as `''`), workScene before/after, transition and a checksum. Parent/branch edges stay
    acyclic (reference edges may cycle). Deletion/removal/reparenting are **tombstones**, never physical
    deletes: `removeNode {confirm:true, policy:'refuse'|'cascade'|'prune', keep?[]}` (a node with visible
    children is refused with `graph/node-has-children` unless cascade/prune is explicit; prune-keep
    reparents the kept boundary nodes to the deleted node's parent; roots cannot be pruned),
    `restoreNode {includeDescendants?}`, `removeEdge`, `reparentNode` (the old structure edge is
    tombstoned with `removed`, and a new `parent` edge records `transition.kind:'reparent'|'prune'`) and
    `updateEdge {edgeId,label}` (rewrites the relation label; `''` clears it; audited like every op).
    `addEdge` and the note-creation path accept `label` directly.
    Unified visibility (`nodeVisible=!deleted`, `edgeVisible=!removed&&!dangling&&both endpoints visible`)
    hides tombstones from summary/query/detail/parent-context/notes by default; `includeDeleted=1` returns
    them. Writes to a tombstone are refused, `syncNode` skips it, and backfill heals a stale visible graph
    node from a deleted note (warning, no audit). `GET …/graph` / `GET …/graph/export` (and GraphPatch
    writes) backfill missing nodes/edges idempotently — existing nodes are authoritative (their
    workScene/title/sessionId/updatedAt are never overwritten, and a converged graph is not rewritten);
    existing (removed/dangling) edges are not recreated. Every successful user/agent graph mutation first
    writes its **audit intent** (one JSON line per op appended to `<doc>/graph/audit.jsonl`) and only then
    saves `graph.json`; an audit-write failure aborts the whole patch with HTTP 503
    `graph/audit-unavailable` (graph.json/note JSON untouched, details carry
    `op/ops/actorKind/actorNoteId/requestId/auditIds/cause`), a save failure appends a best-effort
    `audit/rollback` entry (reason `graph save failed`) and rethrows with `auditId`/`rollbackAuditId`, and
    `auditId` is returned only after the commit succeeds. A missing audit backend is tolerated only for
    legacy/test compositions (warning, `auditId:null`). `GET …/graph/audit` reads newest→oldest from the live
    segment only; the journal rotates at 2 MiB and keeps the newest 3 segments; automatic sync does not write
    audit. **Snapshots are reused by content signature** — `sha256(stableStringify({title,kind,workScene}))`
    equal to the node's `snapshotSignature` with its `snapshotId` still indexed means no file/index growth —
    and before every graph write unreferenced snapshots are GC'd (reference set = every
    `node.snapshotId`/`node.snapshotIds` and `edge.baseSnapshot`/`edge.childSnapshot`; newest 8 kept per node,
    ≤600 entries overall, files deleted, graph `warnings` only, never an audit entry). Tombstones keep their
    referenced snapshots/edges and still count against the quotas; tombstone/audit-segment/session-log cleanup
    is still a later batch.
    `GET …/graph/query?start=` returns 404 for a deleted/unknown start by default and filters
    deleted/dangling nodes/edges (`includeDeleted=1` shows them). Note sessions receive a
    `[graph-context]` parent chain injected into the prompt (**strict ≤5000 UTF-8 bytes including the
    `[graph-context]` header line and the `---` block separators**, ≤4 levels; an oversized block keeps its
    title line and appends fields by objective → last assistant → quote → artifacts → edge delta priority,
    ends with `…[truncated]`, deeper ancestors get a reserved title budget so they cannot starve, and the
    returned `{text,bytes,truncated,layers,droppedLayers}` keeps `bytes===Buffer.byteLength`; a deleted
    ancestor is reported as a `已删除父节点: <title>` line that still counts against the budget and the walk
    continues above it),
    and can only submit schema-validated **GraphPatch**
    operations through the agent-scoped `graph_patch`/`graph_query` tools (never global); an agent may only
    modify its own subtree: every edge operation is anchored on `from`, **structure edges** (parent/branch/
    selection/quote/embed/reply — `addEdge` defaults to `reply`) additionally require `to` inside the same
    subtree (else 403 `graph/forbidden` with `actorNoteId/from/to/type`), while `reference` edges may cross
    subtrees and HTTP patches stay document-scoped user paths.
    Writes are always host-authoritative and HTTP/patches share the same validation/audit path. A GraphPatch
    `updateNode {title}` also writes back the note JSON title (`titleSource:'manual'`, response
    `titlesSynced`) so the graph and the note list agree; tombstoned nodes refuse writes. The workbench 图 tab (`?graph=1`) mounts the self-contained **graph-view** module
    (`assets/graph-view.js`, `window.PTGraphView`): it draws the whole document at once (nodes plus all
    7 edge types distinguished by colour/line style/arrowheads, legend, stats/warnings; tombstones
    and dangling edges are hidden by default unless “show deleted” is on), lays out deterministically by level, supports drag-pan, wheel zoom
    (cursor-centred), fit/reset, hover adjacency highlight, title/id search, root filtering, a node
    inspector (workScene objective/last assistant/artifacts/selection, parent-chain context, incoming/
    outgoing edges; click an adjacent node to traverse, “open in note”, or rename through a GraphPatch, **recent audit** via `GET …/graph/audit?nodeId=&limit=20`, and
    delete/restore/move actions), an
    edge inspector (from/to/type/label/delta/transition/checksum/base+child snapshots; the label is
    editable inline), a full-window “expand” overlay that keeps state on close, and narrow-sidebar
    readability (fit ≥34%, single click focuses to 90%). Every graph mutation UI action — rename, delete
    with `refuse`/`cascade`/`prune`-keep strategy dialog and impact summary, restore with descendants, move
    to parent (self/descendants/current parent excluded, roots fixed), remove edge (structure-edge warning),
    edit/relabel edge — posts the existing GraphPatch route and is audited append-only **without a new
    mutation route**; drag-to-reparent is deliberately not implemented (the parent picker covers it).
    The notes tab is a side-by-side **chat + graph console** split: chat on the left, the graph panel on the
    right (320–520 px, draggable/keyboard resizable, collapsible, persisted in
    `pt.notesGraphWidth`/`pt.notesGraphCollapsed`; a narrow pane turns it into an overlay drawer) with a
    toolbar for new node / connect nodes / refresh / expand / 「拉出」. The console
    (`assets/graph-console.js`, `window.PTGraphConsole`) creates a node from a prompt — optionally seeded by
    a passage selected in the reader and optionally connected to a parent with a natural-language relation
    — then sends the node's first turn through the normal note stream; it also creates edges between two
    existing nodes and posts graph patches itself. 「拉出」 opens the standalone
    `assets/graph-window.html?doc=<docId>&lang=<lang>` window (full graph view + the same node/edge
    creation; it consumes the note turn's NDJSON directly and stays in sync through the
    BroadcastChannel `pt-paper-graph`). The graph view itself is mounted in three surfaces: `mode:'full'`
    in the 图 tab, `mode:'compact'` inside the console, and full mode in the graph window. Edges render
    their `label` on the canvas; an empty label is filled by the agent after the child's next successful
    turn, and `POST …/graph/auto-label {edgeId}` fills an existing edge on demand (a model failure returns
    `generated:false` and keeps the label empty, never blocking the edge). Compact mode keeps
    fit/reset/search/show-deleted/refresh/expand and the canvas, hides legend/root filter/inspector, and
    adds the live turn badge `setLiveStatus` plus archived/tombstone indicators; data comes from
    `/graph/export` plus on-demand node/audit detail, and all text is assigned with `textContent` (SVG with
    `createElementNS`).
11. **Public evidence tree (document-scoped, content-addressed)** — `lib/evidence.js` keeps
    `<doc>/evidence/tree.json` + `.bak` + content-addressed `blobs/<sha256>` shared by every note of the
    document: entries (`ev_<hash16>`) with kind quote/file/web/note/derived/image, source, tags, refs
    (evidence→evidence, cycles allowed) and links (evidence↔note); the same payload is idempotent (same
    id/hash, existing blobs are not rewritten) and binary/image payloads are read back as base64. The Host
    injects an `[evidence-context]` list (≤8 items; no separate NDJSON frame — it is part of the injected
    prefix alongside `[graph-context]`/`[edge-context]`), resolves
    `[ev:<id>]` citations in assistant replies into an NDJSON `citations {known,unknown}` event after the
    turn, and the workbench 证据 tab (`?evidence=1`) offers search, “add from selection”, JSON export,
    list/detail views with clickable chat citations. Note agents write only through the agent-scoped
    `evidence_add`/`evidence_query`/`evidence_link` tools (never global); the evidence tree
    is document-isolated and never written directly by a session.
12. **Runtime skill dock (plugin-internal code-engineering skills)** — the editable source of truth is the
    plugin's own runtime store `<stateRoot>/skills/skills.json` (atomic writes, `.bak`, serialized writes);
    the bundle `skills/` folder (delivery-base/build/verify/revise + docs-owner) is a read-only first-run
    seed and is never written back. Skills have a scope tier: `base` skills are injected into every note
    turn; `workflow` skills only when the note composer is in “code” mode, where each turn may select a
    **set** through `skills[]` — omitted = every enabled workflow skill (auto), `[]` = no workflow skill
    (base still injected), an explicit list = only those ids (deduplicated, at most 20, each one existing/
    enabled/`workflow`, else HTTP 400). The legacy single per-note `skill` field still works when `skills`
    is absent; sending both is a 400. Injection is deterministic (order then id) and **full-text with no
    character/token budget and no truncation**: every selected skill is injected verbatim and the
    `skill-context` NDJSON event (exact text/bytes and `budget:{maxChars:0,usedChars,clipped:false,
    unlimited:true}`, where 0 = unlimited) is reported before the session events. The runtime store limits
    (≤200 skills, content ≤200000 characters, ≤32 references of ≤40000 characters, ≤8 MiB serialized) are
    disk-safety caps only, not injection caps. The workbench “技能” tab lists/edits/creates/deletes/enables
    skills, restores missing built-ins, and shows a full-text injection preview identical to real injection
    (with the same multi-select semantics); the console skill dock uses per-row “inject this skill”
    checkboxes plus select-all/clear/auto and previews exactly the selected subset, auto-falling back to
    the legacy `{mode}` preview with an explicit notice on an older Host; the note composer's
    “＋ 新建技能…” entry creates user-defined skills too. Skills never enter the Harness global skill
    catalog and the translation pipeline never loads them.
13. **Readable-only readiness + quality gate** — a job is readable only when it is `completed`, the final
    alignment was written, `translated.html` exists and is not the renderer fallback, and the quality gate
    is not `blocked`; `translationReady`/`compareReady`/`readerReady` are derived from that condition and a
    running job never publishes a ready flag. The `qa` stage runs deterministic checks (every display
    equation parses with KaTeX or is an auditable last-resort `image_fallback`, untranslated rate ≤2% with
    no 2+ consecutive untranslated blocks using the shared `isProseTranslatableBlock` denominator
    (verbatim-like extraction artefacts excluded), no raw `\(`/`\[` residue, an inline-math sanity warning net,
    figure insertion count, render artifacts) plus a
    batched vision page inspection (`qaMode: full|sample|off`, 4 rendered pages per request, page PNGs from
    `python/pages_to_png.py`, 280s wall-clock budget) and writes `qa-report.json` (with
    `deterministic.imageFallback` and per-check warnings); the compact
    `publicJob.qualityGate = {status, checked, issues}` drives the UI.
    `blocked` keeps the reader closed with the reasons and a retry action (the user may still open the
    translation with an explicit quality warning), `warn` stays readable with an issue summary. Vision
    ability is probed per job: when the configured route does not accept image input, the equation stage
    falls back to the legacy text-reconstruction *auto* policy with `vision_available=false` (and an empty
    `vision-equations.json` report), while QA degrades to deterministic checks with a warning (never a
    failed job, never a fake `passed`).
14. **Bilingual plugin UI** — a 中文/EN toggle in the panel header switches every plugin label; the
    translated paper keeps the target language chosen when the job was created.

## Where things live

- **Sidebar icon → console**: a full-height app shell with a topbar, the in-page paper viewer and a
  collapsible right bookmark sidebar (素材库/翻译选项/任务与队列/技能坞). The library rail accepts
  `.pdf`/`.docx` upload and drag-drop, supports folders/import/rename/move/remove and right-click actions;
  the queue shows the current job, progress/logs and history rows (open/cancel, delete only for settled
  jobs); the translation options tab edits the shared translation preferences; the skill dock edits the
  runtime skills (including creating user-defined ones) with a full-text multi-select injection preview. Focus mode
  collapses the sidebar; sidebar open/tab/width is
  persisted in localStorage (`pt.sidebar.open/tab/width`; width 280–880, default 420); the in-page viewer
  splits source PDF and translation/progress with a draggable divider (`pt.splitRatio`); quality-gate
  states (passed/warn/blocked + reasons/retry) are shown in the viewer and file tab. Window launcher:
  in-page viewer is primary; the “Workbench window” topbar button / “在工作台窗口打开” context item opens
  the standalone window once; when the in-page viewer is empty the topbar button opens the workbench
  **without** a document (the workbench shows its empty state and follows the active view) instead of
  falling back to the first library document; there is no “new tab” button anymore. The console is the
  only writer of the process-local active view: opening a document/job writes it back, deleting the shown
  document/job clears it, and a console remount restores the view from the Host (never from localStorage).
- **Workbench window**: `/paper-translator/assets/workbench.html?doc=…` (or `?job=…`; `&notes=1` opens the
  notes sidebar, `&graph=1` the graph tab, `&evidence=1` the evidence tab, `&skills=1` the skill dock),
  opened by the console as a
  system-browser window on Desktop / same-origin popup on the web. The Host process-local **active view** is
  the only authority for which paper the window shows: on boot it fetches `GET /api/active-view`, loads that
  paper (ignoring a stale `doc`/`job` in the URL), or shows the “论文视窗为空” empty state when the view is
  empty; it re-checks on a 2s visible-window poll, on BroadcastChannel `view` hints and on focus/visibility,
  and it never writes the active view. The URL `doc`/`job` params are only a fallback for an older Host
  (404/405). `#app` is a flex column (bar 46px /
  optional notice / main / status 24px); `#wb-main` fills the viewport minus those bars and the
  frame/compare/sidebar panes fill it. The main area is the continuous structured dual-pane reader
  (`workbench.js` fetches the host ReaderModelV2 from `/reader`; the `assets/compare.js` compatibility
  layer mounts the shared `assets/doc-reader.js` renderer; no iframe): two paper columns that each scroll
  independently, restore the document structure from the per-block style, highlight the same sentence pair
  on both sides on hover, and never auto-scroll or auto-align. A compare/single toggle (single = translation
  only), a draggable splitter (20–80%, double-click 50/50, persisted as `pt.compareSplit`), lazily mounted
  24-block segments per column, per-side 60–240% zoom, LaTeX hydration on approach (`[公式]` badge when
  KaTeX fails) and explicit “untranslated” markers. There is no sync-scroll or jump-to-counterpart control.
  It opens the reader only for a completed readable job; a running
  job shows stage/progress; a 404/409/v1 payload or mount failure falls back to the `reader.html` iframe.
  The right
  sidebar has 文件/随笔/图/证据/技能 tabs sharing one slot; a always-visible toggle collapses/expands it
  with a 220ms transition persisted in `pt.wbSidebarCollapsed`; its width can be dragged (pointer capture)
  or adjusted with ←/→ and is persisted to viewer-state (`doc:<id>.sidebarWidth`, clamped 280–1200,
  default 420, ≤62% of the window) and restored on reload/reopen; it fills the window height and is hidden
  below ~900px width by the existing responsive rule. The panels are: file panel (browse/upload/mkdir/delete/
  preview + complete outputs; `notes/`/`graph/`/`evidence/` entries carry an “internal data / edits require
  approval” badge and every mutation there opens the approval dialog before replaying); note panel (the
  notes tab is a **chat + graph split**: chat on the left and the graph console on the right — draggable
  320–520 px, collapsible, persisted in `pt.notesGraphWidth`/`pt.notesGraphCollapsed`, overlay drawer on
  narrow panes, toolbar with new node / connect nodes / refresh / expand / 「拉出」; clicking a graph node
  opens its session and highlights it, “新建随笔” creates a root and selects it, a tombstone click only
  explains recovery (never opens the 404 detail), archived nodes show a “归”
  badge from the derived notes `archived` field, and a narrow 380–420px sidebar never overflows
  horizontally; live session chat
  rendered as one **task-briefing card per turn** — current action/status, next plan step, one-line
  approach, elapsed/steps, a default-collapsed “Steps N” process dropdown (tool call+result share a row),
  failure auto-expand, card moving into the chat log at turn end, history rebuilt from the transcript,
  hidden protocol noise, expandable `skill-context` chip, clickable reference chips
  (`[ev:…]`/`[[block:…]]`/`[[file:…]]`/`[[note:…]]`), `present` file cards with in-window preview,
  collapsible artifacts — a
  Todo dock above the composer, a self-growing textarea, composer attachments (button + drag-and-drop),
  selection chip, `naming`-driven title refresh, “open in Harness”, 对话/代码 mode
  switch and a multi-select workflow-skill picker in code mode persisted as `pt.noteSkills.<noteId>`; the
  topbar 随笔 button opens it and creates a root, `?notes=1` deep-links it); graph panel (whole-graph
  visualisation, node/edge inspector with relation label + recent-audit panel, traversal, create node/edge,
  rename/delete/restore/move-to-parent/remove-edge/relabel, show-deleted tombstones, full-window expand,
  「拉出」 graph window, JSON export; every mutation posts the existing GraphPatch route and is audited;
  empty edge labels are filled by the agent or `POST …/graph/auto-label`); evidence panel
  (summary, search, add-from-selection, JSON export, list/detail, clickable citations); and skill dock
  (runtime skill list with scope/enabled/builtin/bytes, editor with title/description/scope/enabled/content,
  create/save/delete/restore-builtins, and a full-text multi-select injection preview for chat/code modes
  with included ids and “已注入 N 字符 · 无上限”). Selecting text in the
  reader opens a five-action context menu: write note (creates
  a root with the selection as seed, no auto-send), quick mark (creates a child with the selection edge,
  no auto-send), ask AI (creates a root and auto-sends an explanation request), add to current note
  (auto-sends a supplement to the active note, or creates a root first), start note with selection
  (creates a root and auto-sends the quoted selection). A busy turn (HTTP 409) shows a friendly message
  and keeps the draft/selection instead of exposing a status code. `reader.html` remains the fallback
  reader; the in-page console viewer is the primary reading surface.
- **Cross-window consistency**: the Host stays the single source of truth. The console and the workbench
  announce invalidations over `BroadcastChannel('paper-translator')` after mutations
  (`{kind,at}`, kind ∈ library/jobs/settings/skills/translate-prefs/view); the receiving window re-reads the
  host snapshot, never the message payload. The notes graph console and the pop-out graph window share
  graph changes over `BroadcastChannel('pt-paper-graph')` (`{type:'changed',docId}`) plus a window
  `pt-graph-changed` event; `storage`/`focus`/`visibilitychange` are fallbacks and the
  1.5s/8s polling stays as the last resort. The Host's process-local `active-view` (below) is the shared
  “which paper is open” authority; it is not carried in the channel message. Translation options are one
  shared key
  `localStorage['pt.translateOpts'] = {targetLang,maxTerms}` (initialized from `health.defaults` and used
  by both windows); starting a translation while a queued/running job already exists for the same
  document/source path returns HTTP 409 with `existingJobId`, and both UIs select that job and show
  “该论文已在翻译中”.
- **Agent tool `paper_translate`**: same pipeline callable from chat, e.g. “Translate
  `arxiv_attention.pdf` into Chinese and verify the terminology.” Returns job id, output paths,
  glossary evidence and counts.
- **HTTP API** under `/paper-translator/api/`: same-origin browser requests are authenticated by the
  DSH session cookie, then the per-process token, then a same-origin loopback fallback. Cross-site
  requests get 403, missing auth 401. There is also an agent-facing `paper_translate` tool.
- **Reader asset**: `/paper-translator/assets/reader.html?job=…&doc=…&mode=notes&compare=1&lang=…`
  (console in-page reading surface and fallback reader when the workbench cannot use `/reader`; same
  continuous structured dual-pane renderer as the workbench, with a compact meta bar, 80–160% zoom and
  hover-only same-pair highlight; it accepts only `version===2` ReaderModelV2 data and shows a readable
  “outdated reader data” state otherwise; its notes/chat are legacy job-scoped). The HTML entries
  reference the shared assets with a version query (`workbench.html` and `reader.html` currently
  `?v=20261128-pt15`; bump the query when changing any cached asset); the
  same canonical serif stack and CJK line-height floor as the workbench apply here.
- **Graph window asset**: `/paper-translator/assets/graph-window.html?doc=<docId>&lang=<lang>` is the
  standalone graph window opened by 「拉出」; it reuses the whole-graph view + graph console, reads/writes
  only through `/paper-translator/api/`, and shares changes with the workbench over
  `BroadcastChannel('pt-paper-graph')` (same-origin static page, no token in the URL).
- Job files: `<workspace>/.dsh-paper-translator/jobs/<job-id>/`.
- Material library: `<workspace>/.dsh-paper-translator/library/` (`library.json` + `files/` uploads).
- Document workspaces: `<docsRoot>/<docId>/` (default docsRoot
  `<workspace>/.dsh-paper-translator/library/docs`): `source/`, `work/`, `output/` (complete outputs
  aggregated from finished jobs), `notes/<rootId>/` (`root.json` + `nodes/*.json` for document-scoped
  margin notes, plus `attachments/` for the node's multi-file inputs), `graph/` (`graph.json` + `.bak` + `snapshots/<sha256>.json` + `audit.jsonl` for the
  document graph and its append-only mutation journal),
  `evidence/` (`tree.json` + `.bak` + content-addressed `blobs/<sha256>` for the shared evidence tree); the
  root is configurable through `GET/PUT /api/settings` and stored in
  `<workspace>/.dsh-paper-translator/settings.json`.
- Note sessions: each note node's conversation lives in the Host session log (`~/.dsh/sessions/…`,
  authoritative transcript, read through the Host `state()`/`events()` history API); note JSON only stores
  metadata/edge/seed plus `title`/`titleSource` (`manual|seed|message|default|summary`; the post-turn
  summary rename is stored as `summary`) and the optional tombstone fields, with the whole
  read→modify→write transaction serialized per logical note (atomic tmp+rename, bounded transient-FS retry;
  cross-process writers remain theoretical). Only public session APIs
  are used; sessions are archive/unarchived through the Host-native `workspaceController` (reversible, no
  hard delete, no session-log deletion).
- Runtime skill store: `<workspace>/.dsh-paper-translator/skills/skills.json` (+ `.bak`) holds the editable
  plugin-internal skills; the bundle `skills/` folder is a read-only first-run seed (never written back).
  base-scope skills are injected into every note turn, workflow-scope skills only in “code” mode via the
  per-turn `skills[]` multi-select, always in
  full text (no character/token budget). Store limits (≤200 skills, content ≤200000 characters,
  ≤32 references of ≤40000 characters, ≤8 MiB serialized) are disk-safety caps only; user-defined skills can
  be created from the console skill dock, the workbench skill tab and the note composer's “＋ 新建技能…” entry.
- Document graph: host-authoritative `graph.json` plus content-addressed snapshots and an append-only
  `graph/audit.jsonl` mutation journal written **before** `graph.json` (audit is the mutation's
  precondition: an audit failure aborts the patch with 503 `graph/audit-unavailable` and zero change; a save
  failure appends `audit/rollback` and rethrows with `auditId`/`rollbackAuditId`); note agents can only
  submit GraphPatches (agent-scoped tools and only within their own subtree; structure edges need both
  endpoints in the subtree, `reference` may cross), never write the graph files directly; a GraphPatch
  `updateNode {title}`
  also writes the note JSON title (graph and notes list stay in sync). Edges record the payload intended at
  creation, a single-line relation `label` (written by `addEdge`/note creation, GraphPatch `updateEdge`, or
  the bounded `POST …/graph/auto-label` helper) and, for the child, a `[graph-context]` parent chain that
  prints `关系: <label>` first plus the `边传递:` delta when present and the explicit `[edge-context]` block;
  deletion/removal/reparent are
  tombstones (`removeNode` refuses a node with children unless `cascade`/`prune` is explicit; `restore`
  clears the tombstone), tombstones stay in graph/note JSON for recovery and count against quotas.
  Snapshots are reused by content signature (unchanged content does not write a file or grow the index) and
  unreferenced snapshots are GC'd before every graph write (newest 8 per node, ≤600 total, reference
  protection); tombstone/audit-segment/session-log cleanup is still a later batch.
- Evidence tree: host-authoritative `<doc>/evidence/` shared by all notes of the document; note agents can
  only add/query/link through the agent-scoped evidence tools, never write `tree.json`/blobs directly.
- Office preview cache: `<stateRoot>/library/previews/` (library sources) and
  `<doc>/output/preview/` (workspace files).
- Viewer preferences: `<workspace>/.dsh-paper-translator/viewer-state.json` (workbench window geometry and
  reader toggles; a UI cache, not document/job truth). The current paper is **not** stored here: it lives in
  the Host's process-local in-memory active view (`GET/PUT /api/active-view`, not persisted, cleared by a
  plugin reload/process exit).
- Browser-local UI preferences: `pt.translateOpts` (shared translation options), `pt.sidebar.open/tab/width`
  (console sidebar), `pt.splitRatio` (console paper-viewer split), `pt.compareSplit` (workbench reader
  splitter), `pt.readerSplit` (reader.html reader splitter), `pt.wbSidebarCollapsed` (workbench sidebar),
  `pt.notesGraphWidth`/`pt.notesGraphCollapsed` (notes graph panel width/collapse),
  `pt.notesGraphConsole` (graph view fit/zoom),
  `pt.focusMode`, `pt.compareOn`, `pt.noteMode.<id>`, `pt.noteSkills.<id>` (JSON `null` = auto/all enabled,
  `[]` = no workflow skill, `[ids]` = explicit subset; the legacy `pt.noteSkill.<id>` string is still read
  as a one-item selection), `paper-translator-ui-lang`;
  none of them carries business state (the current paper is in the Host memory active view, not here).

## Architecture

```
Console (client.js)                          Host (index.js)
───────────────────                          ────────────────
sidebar.panellist ──opens──▶ main slot       tool: paper_translate
  app shell: topbar / in-page paper viewer   HTTP API + cookie/token auth
  right bookmark sidebar: library /          serial job queue + batch records
  translate options / jobs+queue / skills    material-library backend (lib/library.js)
  focus mode / settings / window helpers     document workspace (lib/workspace.js)
        │                                    reader model v2 (lib/document.js)
        │                                    alignment v2 + compat compare v3 (lib/compare.js)
        │                                    note store (lib/notes-store.js)
        │                                    note sessions (lib/note-sessions.js)
        │                                    note graph (lib/graph.js)
        │                                    note article index + tools (lib/article.js, lib/note-article-tools.js)
        │                                    post-turn naming (lib/note-naming.js)
        │                                    evidence tree (lib/evidence.js)
        │                                    runtime skills (lib/skill-store.js + lib/skills.js)
        │                                    health defaults / duplicate-job guard
        │                                    viewer-state cache (lib/viewer-state.js)
        │                                    active view: process-local current-paper pointer (memory only)
        │  BroadcastChannel('paper-translator') invalidation {kind,at} (console ⇄ workbench)
        │  one window.open on Desktop (null = success) / one popup on web
        ▼                                             │
  Workbench window (system browser / popup)           │
  flex column: bar 46 / notice / main / status 24     │
  topbar: compare / zoom / sidebar                    │
  dual-pane structured reader (doc-reader.js) / files │
  right sidebar: 文件 | 随笔(chat+graph) | 图 | 证据 | 技能         │
        │                                             │
        └─────────────── fetch /api/* ────────────────┤
                                                      │
                   ┌─────────────────┬────────────────┼──────────────┬────────────────┐
                   ▼                 ▼                ▼              ▼                ▼
          python/extract_paper   lib/llm.js   lib/alignment.js  python/render_paper  reader.html
          (PyMuPDF geometry)     glossary +   sentence alignment (HTML/print/MD)   (fallback)
                                 translation        │                 │
                                                    ▼                 ▼
                                              alignment.json   headless Chromium
                                              alignment-v2.json --print-to-pdf → translated.pdf
                        extraction style + translations + manifest → lib/document.js
                                              → ReaderModelV2 (/reader) → doc-reader.js dual panes
          native crops → assets/locked + assets/manifest.json; renderer inserts originals by index
          finished jobs → translated.pdf/html/md copied into <doc>/output/ (complete outputs only)
          note nodes → real DSH sessions (session/event → NDJSON; transcript from session logs)
          note context → bounded [article-context] + 4 scope-local article_* tools (lib/article.js)
          note attachments → <doc>/notes/<rootId>/attachments/ + bounded [attachments-context]
          post-turn naming → one-line node title (titleSource summary) + empty parent-edge label (GraphPatch updateEdge)
          notes graph UI → assets/graph-console.js in the notes tab; assets/graph-window.html popup (BroadcastChannel pt-paper-graph)
          skill injection → runtime skill store; base every turn / workflow in code mode (full text) → NDJSON skill-context
          active view → console writes GET/PUT /api/active-view; workbench follows read-only (2s poll + view hints)
          document graph → <doc>/graph/graph.json + snapshots; note agents submit GraphPatches only
          evidence tree → <doc>/evidence/tree.json + blobs; note agents submit evidence tools only
```

- The Client bundle is a plain JS module-loader factory: no build step, no duplicate React. It renders
  the console app shell (topbar, in-page paper viewer, collapsible bookmark sidebar with
  library/translation options/jobs/skills), keeps the page non-scrolling, and owns the window-opening
  helpers. `isDesktopShell()` detects the DSH Electron shell (`Electron/` UA or `window.dshDesktop`);
  `openStandalone()` makes **exactly one** `window.open` on Desktop and treats the
  shell's null return as success (no retry, no false “popup blocked”, no in-page fallback), while web
  profiles make one named popup attempt and fall back in-page only when it is blocked. The console is the
  only writer of the process-local active view: opening a document/job writes it back (fire-and-forget),
  deleting the shown document/job clears it, and `refreshAll` reconciles it idempotently (a manual open
  from the last 2s wins; stale/deleted ids are ignored), so a console remount restores the view without
  localStorage.
- The Host bundle uses only Node built-ins plus Cordis services (`tools`, `web`, `llm`, `subprocess`,
  `webServer`, optional `connection`), so it installs as an ordinary profile bundle.
- The workbench window is a Host-served static page and keeps no truth of its own: documents/jobs/reader
  data and workspace files come from `/api/*`, while window geometry, compare/zoom and sidebar width go to
  the Host **viewer-state cache** (a UI preference store, not a second state backend). Which paper it shows
  is the Host process-local **active view** (`GET /api/active-view`, memory only, `persistent:false`): the
  workbench fetches it on boot (authoritative; an empty view shows the “论文视窗为空” state and a stale URL
  `doc`/`job` is ignored), polls it every 2s while visible, re-checks on `view` invalidation hints and
  focus/visibility, and never writes it. Its layout is a
  flex column (`#app`), `#wb-main` fills the viewport minus the 46px bar and 24px status, and the
  always-visible sidebar toggle collapses the pane with a 220ms transition (state in
  `pt.wbSidebarCollapsed`); `#wb-compare` is a unique id.
- The Host maintains the **active view** in plugin-process memory only (`activeView =
  {docId,jobId,at,updatedAt,rev}`; never written to disk or localStorage): `GET/PUT
  /api/active-view` (apiVersion 1, body ≤4 KiB, `{docId?,jobId?}`, docId is the primary key when both are
  given, all-null/empty clears, `rev` increments, no broadcast). A plugin reload or process exit resets it
  to `view:null` — that is the “real reset”. It is a shared view pointer only, never business truth for
  jobs/library, and the workbench is a read-only follower.
- Cross-window consistency is invalidation-only: after mutations the console/workbench post
  `{kind,at}` on `BroadcastChannel('paper-translator')` (library/jobs/settings/skills/translate-prefs/view);
  the receiver re-reads the Host snapshot and never trusts the payload. `storage`/`focus`/
  `visibilitychange` are fallbacks and polling (1.5s running / 8s idle) remains the last resort.
  Translation options are one shared localStorage key (`pt.translateOpts`), initialized from
  `health.defaults`; the Host stays the only business source of truth.
- `POST /api/jobs` is idempotent per document: while a queued/running job exists for the same docId or
  resolved sourcePath the Host returns HTTP 409 with `existingJobId`; settled jobs allow re-create and
  batch resume is unaffected. The guard is reserved synchronously in one process (no `await` between
  guard and `jobs.set`, rollback on job-dir failure); both UIs select the existing job and show a
  friendly message instead of a raw conflict.
- The material library shares the plugin state directory but is an **independent viewer backend**: it
  never creates or mutates jobs; the document↔job association is a read-only join. Each document's
  workspace is managed by the Host (`lib/workspace.js`): source mirror, user files, complete outputs and
  Office preview caches. Only finished deliverables are aggregated into `output/`; per-block job
  artifacts stay in the job directory.
- The reading model is generated by the Host: `lib/compare.js` produces the deterministic alignment v2
  (an internal preview at the end of the translate stage, then the final alignment after formula repair;
  only the final write makes the job potentially readable), and `lib/document.js` combines extraction
  (per-block style), translations, the asset manifest and alignment v2 into **ReaderModelV2**
  (`GET /api/jobs/<id>/reader`, `version:2`): front-matter blocks, document-ordered blocks with a required
  11-field style, sentence/pair ids mapped from alignment v2, and the kind-specific asset/LaTeX/text
  payloads. The Host returns plain text/asset URLs/LaTeX only, never HTML, and never re-splits sentences;
  legacy jobs without per-block styles get deterministic kind/level fallbacks (one warning) and their
  alignment is lazily built/persisted on the first `/reader` request. `assets/doc-reader.js` renders the
  model as the shared continuous dual-pane reader used by both the workbench (through the
  `assets/compare.js` `PTCompare` compatibility layer) and `reader.html`; reading typography uses the
  canonical serif stack (Latin faces then the installed Regular `"Noto Serif SC"` CJK face and fallbacks)
  and CJK blocks get a 1.42×font-size line-height floor while non-CJK blocks keep the extracted line height.
  The old `compare-model` v3
  endpoint (`lib/compare.js`) is kept intact for compatibility but is no longer used by the UI.
- Margin notes are document-scoped: `lib/notes-store.js` stores roots/nodes/edge/seed (plus
  `title`/`titleSource`: seed/edge-derived, a provisional first-message title, a one-line summary title
  after every successful turn — `titleSource:'summary'`, manual never overwritten — and lazy migration of
  legacy placeholders) under
  `<doc>/notes/<rootId>/`, and `lib/note-sessions.js` backs every node with its own real DSH session
  (`agentPreset:'standard'`, cwd = the root folder, approval pinned to `never`, official resume). The
  Host streams normalized NDJSON events (including `todo-write`), derives transcripts from the
  authoritative session log through the Host `state()`/`events()` API (Host
  injected context is filtered out of user bubbles) and only ever creates/subscribes its own sessions.
- Note turns get bounded extra context from three sources in addition to skills/graph/edge/evidence:
  `lib/article.js` derives an in-memory article index from the newest completed job's ReaderModelV2 and
  `lib/note-article-tools.js` exposes the four scope-local `article_*` tools (`article-not-ready` instead
  of throwing); the note root's `attachments/` folder yields a bounded `[attachments-context]`; and
  `lib/note-naming.js` builds the one-line title/edge-label requests used by the post-turn `naming` step
  (bounded model calls with deterministic fallbacks; failures only log and never block `done`).
- The document graph is Host-authoritative (`lib/graph.js`): `<doc>/graph/graph.json` (+ `.bak` and
  content-addressed `snapshots/`) stores nodes/workScene and edges (base/child snapshots, the payload
  intended at creation, workScene before/after, transition, checksum); parent/branch edges are acyclic,
  reference edges may cycle. Removal/reparenting are tombstones (graph node `deleted` + note JSON tombstone;
  edges `removed`/`dangling`), with refuse/cascade/prune-keep policies, restore, unified visibility and
  `includeDeleted` reads; graph audit is strictly ordered before the graph save (audit failure → 503
  `graph/audit-unavailable`, save failure → `audit/rollback`), an agent may only write its own subtree
  (structure edges need both endpoints inside it; `reference` may cross), and `GET …/graph` /
  `GET …/graph/export`
  (also before GraphPatch writes) backfill older
  documents idempotently (creating only missing nodes/edges; an existing node's workScene/title/sessionId/
  updatedAt is never overwritten and a converged graph is not rewritten). Snapshots are reused by content
  signature (unchanged title/kind/workScene reuses the existing snapshot file/index entry) and unreferenced
  entries are GC'd before every graph write (newest 8 per node, ≤600 overall, reference protection, graph
  warning only). Note sessions get a
  `[graph-context]` parent chain injected into their prompt (≤4 levels; **strict ≤5000 UTF-8 bytes including
  the header and `---` separators** — an oversized block keeps its title line and appends fields by priority
  ending in `…[truncated]`, deeper ancestors get a reserved title budget so they cannot starve, the returned
  `{text,bytes,truncated,layers,droppedLayers}` keeps `bytes===Buffer.byteLength`, and a deleted ancestor is
  reported as one `已删除父节点: <title>` line and the walk continues above it) and may
  only submit schema-validated GraphPatches via the agent-scoped `graph_patch`/`graph_query` tools
  (registered on the note agent only, never globally); HTTP patches and tools share one validation path.
  A GraphPatch `updateNode {title}` also writes the note JSON title, so the graph and notes list agree;
  edges carry an additive relation `label` (single line, ≤200 code points; written by `addEdge`,
  `updateEdge`, or the bounded `POST …/graph/auto-label` helper) and the graph console/window
  (`assets/graph-console.js` + `assets/graph-window.html`) is only a client of the same routes
  (`/graph/export`, `/graph/patches`, `/graph/auto-label` and the notes route), not a second state backend.
- The runtime skill store is Host-authoritative (`lib/skill-store.js`): `<stateRoot>/skills/skills.json`
  (+ `.bak`, atomic and serialized writes) is the editable source of truth, and the bundle `skills/` files
  are a read-only first-run seed. `lib/skills.js` injects `base` skills every note turn and `workflow`
  skills only for `mode:"code"`, where the per-turn set comes from `skills[]` (omitted = all enabled,
  `[]` = none, an explicit subset = those ids; at most 20 after dedupe, and the legacy single `skill` id
  still works when `skills` is absent). It orders them by
  `order` then id and injects every selected skill in full — **no character/token budget, no truncation**
  (`budget:{maxChars:0,usedChars,clipped:false,unlimited:true}`) — and builds the exact
  `[skill-context]` block reported by the NDJSON `skill-context` event and the preview API; injected
  context order is skill → graph → edge → evidence. Store limits (≤200 skills, content ≤200000, ≤32 references of
  ≤40000, ≤8 MiB serialized) are disk-safety caps only; user-defined skills can be created from the console
  skill dock, the workbench skill tab and the note composer's “＋ 新建技能…” entry. Skills are
  plugin-internal only — never part of the Harness
  global skill catalog, and the translation pipeline never loads them.
- The public evidence tree is Host-authoritative (`lib/evidence.js`): `<doc>/evidence/tree.json` (+ `.bak`
  and content-addressed `blobs/<sha256>`) is shared by every note of the document, with idempotent
  content-addressed entries, evidence→evidence refs (cycles allowed) and evidence↔note links. Note sessions
  get an `[evidence-context]` list (≤8 items, part of the injected prefix after the graph/edge blocks) and may only write through
  the agent-scoped `evidence_add`/`evidence_query`/`evidence_link` tools (registered on the note agent
  only, never globally); the Host resolves `[ev:<id>]` replies into an NDJSON `citations` event.
- KaTeX (0.16.22) is vendored under `assets/katex/`; each job gets a local copy so `file://` print HTML
  is self-contained. Re-fetch with `python tools/fetch_katex.py` if needed.

## HTTP API surface

Full signatures, auth rules and error contract: the table below (the development workspace additionally
keeps a longer `docs/architecture/host-api.md`).

| Area | Endpoints |
|---|---|
| health | `GET /api/health` (incl. `version` = plugin version (currently `1.10.0`), `codegen` = host reload probe (currently `v1.20.0-article-graph-ops`), `origin`, `viewerState`, `activeView` = `{apiVersion:1,persistent:false,scope:'process'}`, `workspaceApi`, `docsRoot`, `notesApi` = `{version:2,docScoped:true,sessions:true,approval:'never',agentPreset:'standard',harnessUrl,attachments:true,attachmentLimit:20,naming:true,namingEvents:['naming'],article:true}`, `articleApi` = `{version:1,docScoped:true,context:'article-context',tools:['article_segment','article_read','article_search','article_outline'],budget:2200,route:'library/documents/:docId/article'}`, `graphApi` (incl. `labels:true`, `naming:true`, `autoLabelRoute:'graph/auto-label'`, `createOps:['node','edge']`, `window:'assets/graph-window.html'`, `mutations:{softDelete,restore,removeEdge,reparent,pruneKeep,policies,notesTombstone,audit:'graph/audit.jsonl',agentScope:'own-subtree'}, ui:{compact:true,liveStatus:true,mutations:['removeNode','restoreNode','removeEdge','reparentNode','updateNode','updateEdge'],auditPanel:true,showDeleted:true}, context:{edgeInjection:'edge-context',budget:{graph:5000,edge:4000},snapshotRetention:8}`), `fileGateway` = `{version:1,reserved:['notes','graph','evidence'],approvals:['write','delete','mkdir'],mode:'mint-approve',ttlMs:300000}`, `sessionApi` = `{archive:true,unarchive:true,hardDelete:false,native:'workspaceController'}`, `evidenceApi`, `notesSkills` = `{…,injection:'full',budget:0,selection:'multi',maxSelected:20}`, `defaults` = `{targetLang,maxTerms,equationRepair,qaMode,reasoningEffort,translateReferences}` from config, `equationRepairModes`, `qualityGate` = `{version,modes,defaultMode,artifacts,blocksReadiness}`, `glossaryApi` = glossary v2 display contract, `visionPipeline` = vision rebuild/QA capability, `stageReasoning`) |
| skills (runtime store) | `GET/POST /api/skills`; `GET/PATCH/DELETE /api/skills/<id>`; `POST /api/skills/preview` (`{mode, skill?, skills?}` — `skills` omitted = all enabled workflow skills (auto), `[]` = no workflow skill, an explicit subset = only those ids (deduplicated, at most 20, each existing/enabled/workflow; `skill` is the legacy single id and cannot be combined with `skills`) → same context builder as real injection; injection is full-text with no character budget: `budget:{maxChars:0,usedChars,clipped:false,unlimited:true}`, preview and the real `skill-context` event are byte-identical for the same state); `POST /api/skills/restore` (`{id?}`, restores missing built-ins without overwriting edits) |
| inputs | `GET /api/pdfs`, `POST /api/upload?name=` |
| jobs | `GET/POST /api/jobs`, `GET /api/jobs/<id>`, `POST /api/jobs/<id>/cancel`, `DELETE /api/jobs/<id>` (settled only; queued/running → 409 must cancel first; removes record + job dir, clears batch job refs, keeps document-workspace outputs). `POST /api/jobs` is idempotent per document: an existing queued/running job for the same docId or resolved sourcePath returns 409 `{ok:false,error,existingJobId}` (settled jobs allow re-create; batch resume unaffected) |
| reader data | `GET /api/jobs/<id>/reader` (**ReaderModelV2**, `reader.version:2`: front-matter blocks, document order, required per-block `style`, sentence/pair ids mapped from alignment v2, asset/LaTeX/text payloads; lazily builds/persists alignment v2 for legacy jobs; 404 unknown job, 409 no extraction/translations; no HTML, deterministic), `GET /api/jobs/<id>/alignment` |
| comparison (legacy) | `GET /api/jobs/<id>/compare-model` (version 3 / `rowLevel:"sentence"`; kept for compatibility and old evidence, not requested by the UI) and `GET /api/jobs/<id>/alignment-v2` (version 2, generator `compare-v2.4`; 404 until generated; lazily built by `/reader` or compare-model) |
| document notes (real sessions) | `GET/POST /api/library/documents/<docId>/notes` (`?includeDeleted=0\|1`; default hides tombstones); `GET /api/library/documents/<docId>/notes/<noteId>` (`?includeDeleted=0\|1`; list roots/nodes and the detail `note` also carry the additive `edgeInjection` metadata `{at,bytes,truncated,chars,source}\|null`; the detail response also carries `attachments:[{name,bytes,type,path,absolutePath,url}]` (empty array when none)); every root/node on the list and the detail `note` carry a **derived** `archived:boolean` (one Host archive-set read per request, missing registry → `false`, never written to note JSON); `POST /api/library/documents/<docId>/notes/<noteId>/messages` (body `{text, mode?:'chat'\|'code', skills?: string[], skill?}`; the workflow multi-select follows the same rules as the preview route, and the per-note skill selection is validated before the stream; NDJSON includes `skill-context`, `graph-context`, `article-context`, `edge-context`, `attachments-context` and `todo-write`, a `naming` frame follows a successful turn, and `done` carries `graphSync:{ok,attempts,error?\|skipped?}` plus `naming`; concurrent turn → 409 JSON, bad mode/skill selection → 400 JSON before the stream, a tombstoned note → 409 JSON `note/deleted` before the stream; a tombstoned parent rejects child creation with 409 `note/parent-deleted`; the 10-minute timeout emits an `error` frame and then cancels the session; stale turn events from a previous turn never settle a new request); `POST /api/library/documents/<docId>/notes/<noteId>/stop`; `GET/POST/DELETE /api/library/documents/<docId>/notes/<noteId>/attachments` (`GET` → `{ok,attachments:[{name,bytes,type,path,absolutePath,url}]}`; `POST ?name=<urlencoded>` raw bytes ≤ `maxUploadBytes`, same-name overwrite; `DELETE ?name=`; ≤20 per note root, over the cap → 409 `note/attachment-limit`); `GET /api/library/documents/<docId>/notes/<noteId>/session` (incl. `archived: true\|false\|null`); `POST …/session/archive` (`{stopActivity?}` → `{ok,noteId,sessionId,archived:true,archivedSessionIds}`) and `POST …/session/unarchive` — Host-native `workspaceController` archiving, reversible, **no hard delete, no session-log deletion**; 503 `session-api-unavailable` / 409 `session-active` / 404 `session-not-found` / 502 `session-archive-failed`; audited. Notes are auto-titled: an omitted title derives from seed/edge (first 40 single-line chars), the first user message gives a still-auto note a provisional title, every successful turn renames the node with a one-line summary (`titleSource:'summary'`; manual titles are never overwritten; NDJSON `naming`), legacy placeholder titles are lazily migrated on read (atomic write-back, `titleSource` `seed`/`default`, idempotent, best-effort graph sync) and the transcript exposes `user`/`assistant`/`tool-call`/`tool`/`todo`/`turn-end` with a `{cursor}` header read through the Host `state()`/`events()` API |
| document article (read-only) | `GET /api/library/documents/<docId>/article` (outline `{title,sourceTitle,pages,blockCount,headings:[{id,page,level,text}]}` plus `apiVersion:1`, `context:'article-context'` and `tools`; an untranslated/unknown document answers `{ok:true,article:null,reason:'article-not-ready'}`); `GET /api/library/documents/<docId>/article/outline` (same outline, no block bodies); `GET /api/library/documents/<docId>/article/segment?noteId=` (this node's seed-resolved slice `{blockIds,pages,sentenceIds,pairIds,sourceText,targetText,matchedBy,bytes}` plus the exact bounded `[article-context]` text; `noteId` is required → 400). Read-only, never returns whole block bodies, no approval needed |
| document graph (host-authoritative) | `GET /api/library/documents/<docId>/graph` (backfill: creates only missing nodes/edges, never overwrites an existing node, no write once converged; summary); `GET /api/library/documents/<docId>/graph/nodes/<noteId>?includeDeleted=0\|1` (tombstones 404 by default; `context` is a `{text,bytes,truncated,layers,droppedLayers}` object or null (strict ≤5000 UTF-8 bytes including the header/separators; node carries additive `snapshotSignature`/`snapshotIds`; no backfill); `GET /api/library/documents/<docId>/graph/edges/<edgeId>?includeDeleted=0\|1` (removed/dangling 404 by default; the additive `label` is included); `GET /api/library/documents/<docId>/graph/audit?limit=&before=&nodeId=` (append-only mutation journal, newest→oldest, paged); `POST /api/library/documents/<docId>/graph/auto-label` (`{edgeId}` → `{ok,edge:{id,label},generated,source:'llm'\|'fallback'\|'existing'\|null}`; one bounded model call, never blocks, a failure keeps the label empty); `POST /api/library/documents/<docId>/graph/patches` and `POST /api/library/documents/<docId>/graph` (schema-validated GraphPatch; ops `setWorkScene` / `updateNode` / `takeSnapshot` / `addEdge` / `addReference` / `updateEdge {edgeId,label}` / `removeNode {confirm,reason,policy:refuse\|cascade\|prune,keep?}` / `restoreNode {confirm,includeDescendants?}` / `removeEdge {confirm}` / `reparentNode {confirm,parentId}`; edges carry a single-line `label` (≤200 code points, `''` when absent), acyclic parent/branch edges, reference cycles allowed, tombstone semantics, `node-has-children` 409 with a `children` summary; `updateNode {title}` also writes the note JSON title, response `titlesSynced`; responses include `auditId`/`auditIds`/`notesSynced`/`notesFailed`; the audit intent is appended before `graph.json` is saved — an audit failure is 503 `graph/audit-unavailable` with zero change, a save failure appends `audit/rollback` and returns the error details with `auditId`/`rollbackAuditId`; HTTP actor is `user`, the agent tool is restricted to the actor's own subtree with both endpoints of a structure edge required inside it (`reference` may cross)); `GET /api/library/documents/<docId>/graph/query?start=&relation=out\|in\|both&depth=&includeDeleted=1` (deleted/unknown `start` → 404 `graph start node not found` by default, BFS filters deleted/dangling); `GET /api/library/documents/<docId>/graph/export` (backfill like `/graph` above) |
| document evidence tree (host-authoritative) | `GET/POST /api/library/documents/<docId>/evidence` (summary / add text·path·base64; content-addressed and idempotent); `GET /api/library/documents/<docId>/evidence/<evidenceId>` (entry + blob utf8/base64); `GET /api/library/documents/<docId>/evidence/query?id=&query=&tags=&kind=&noteId=`; `POST /api/library/documents/<docId>/evidence/links` (evidence→evidence refs / evidence↔note links); `GET /api/library/documents/<docId>/evidence/export` |
| legacy job notes | `GET/POST /api/jobs/<id>/notes`, `GET/PATCH/DELETE /api/jobs/<id>/notes/<noteId>`, `POST /api/jobs/<id>/notes/<noteId>/chat` (NDJSON; reader.html fallback only) |
| batches | `GET/POST /api/batches`, `GET /api/batches/<id>`, `POST /api/batches/<id>/cancel`, `POST /api/batches/<id>/resume` |
| material library | `GET /api/library`; `POST /api/library/folders`; `PATCH/DELETE /api/library/folders/<id>`; `POST /api/library/documents?name=&folderId=` (pdf/docx); `POST /api/library/import`; `GET/PATCH/DELETE /api/library/documents/<id>` (DELETE `?workspace=1` for two-level delete); `GET/HEAD /api/library/documents/<id>/file`; `GET/HEAD /api/library/documents/<id>/preview` |
| document workspace files | `GET/POST/DELETE /api/library/documents/<id>/files`; `POST /api/library/documents/<id>/files/mkdir`; `GET/HEAD /api/library/documents/<id>/files/content` (Range/HEAD/download); `GET/HEAD /api/library/documents/<id>/files/preview` (Office→PDF). Mutation of the bookkeeping trees `notes/`, `graph/`, `evidence/` requires a one-shot approval: `POST /api/library/documents/<id>/file-approvals` (`{op:'write'\|'delete'\|'mkdir', path, recursive?, bytes?}`) → user approve/deny via `POST …/file-approvals/<approvalId>/approve\|deny` → replay the file request with `X-PT-Approval` (or `?approval=`); unapproved → 409 `{ok:false,error,code:'approval-required',op,path,recursive,hint}` with no side effect; one shot, approve→consume window 60s, pending TTL 5min, ≤20 pending/doc; `GET …/file-approvals` lists pending; `GET …/files` entries carry `bookkeeping:true`; approvals and executed file mutations are audited |
| settings | `GET/PUT /api/settings` (docsRoot for new document workspaces) |
| workbench / viewer state | `GET/PUT /api/viewer-state` (per-document window geometry + reader toggles; UI preference cache) |
| active view (process-local) | `GET /api/active-view` → `{ok, apiVersion:1, persistent:false, rev, view:{docId,jobId,at}\|null, updatedAt}`; `PUT /api/active-view` body ≤4 KiB `{docId?, jobId?}` (at least one field; string-or-null ids trimmed to 1–120 chars matching `^[A-Za-z0-9._:-]+$`; docId is the primary key when both are given; null/empty clears; `rev` increments; no broadcast). Memory only — a plugin reload/process exit resets to `view:null`. The console is the only writer; the workbench follows read-only (404/405 → URL `doc`/`job` fallback) |
| files / assets | `GET /api/file?job=&name=`, `/paper-translator/assets/*` (incl. `workbench.html`, `workbench-notes.css`, `reader.html`, `doc-reader.js`/`doc-reader.css`, `compare.js`/`compare.css`, `graph-view.js`/`graph-view.css`, `graph-console.js`, `graph-window.html`/`graph-window.js`, `notes-refs.js`, `skill-picker.js`/`skill-picker.css`); HTML entries are `no-store`, other assets cache for 24h — bump the HTML `?v=` query when changing any asset (current version: `20261128-pt15` in `workbench.html`, `reader.html` and `graph-window.html`) |
| experimental / diagnostic | `POST /api/vision-probe` (read-only diagnostic probe; the normal pipeline runs its own vision equation-rebuild and page-QA stages and never depends on this route) |

`POST /api/jobs` accepts a workspace-relative `path` **or** a material-library `docId` (docId wins),
plus `targetLang`, `maxTerms` (0 = model decides; 4–64 soft cap), `translateReferences` (default from
plugin config, same source as `health.defaults`), and per-job `equationRepair` / `qaMode` /
`reasoningEffort` / `inlineReasoningEffort` overrides. A job is readable only when it is completed and
its quality gate is not `blocked`; `publicJob.qualityGate = {status: passed|warn|blocked, checked,
issues}` summarizes `qa-report.json` (full report in `result.quality`).
A second queued/running job for the same document or source path is rejected with HTTP 409
`{ok:false,error,existingJobId}` (settled jobs allow a new attempt; batch resume is unaffected).
Translation jobs only accept PDF sources;
library Word documents can be viewed/previewed but not translated. The `paper_translate` tool exposes
the same options (`path`, `target_lang`, `max_terms`, `translate_references`, `equation_repair`,
`qa_mode`, `reasoning_effort`).

## Configuration

The bundle patch inserts one row; edit `config` in a profile patch to tune it:

```yaml
- insert:
    - id: paper-translator
      name: '@page996/dsh-paper-translator'
      config:
        targetLang: zh-CN        # default target
        maxTerms: 0              # 0 = the model decides the key-term count (4-64 = soft cap)
        equationRepair: vision   # vision = page-crop rebuild + deterministic fallback (default)
                                 # all = alias; auto = deterministic-only saver; text = legacy experiment
        qaMode: full             # quality-gate vision inspection: full | sample | off
        reasoningEffort: ''      # '' = adapter default; off|low|high|max for plugin LLM calls
        inlineReasoningEffort: low  # inline-math repair stage budget
        provider: ''             # empty = use the default model selection
        model: ''
        # workspaceDir/pythonPath/chromePath: '' = auto-detected (docs/ENVIRONMENT.md)
        workspaceDir: ''
        pythonPath: ''
        chromePath: ''
        jobsDir: .dsh-paper-translator
```

`workspaceDir` is where PDFs, job outputs and the material library live. It is optional: when empty the
plugin uses the session's working directory, and a profile that keeps its data elsewhere pins this one
value in its own `cordis.patch.yml` (the bundle itself ships no machine paths).

The environment keys are all optional and empty by default — the Host discovers them per machine
(`docs/ENVIRONMENT.md`):

- `pythonPath`: a Python 3 interpreter to use. Empty = discovered from `py`/`python`/`python3`, `PATH`
  and the platform's install locations, then the plugin's own environment.
- `chromePath`: Chrome/Edge/Chromium for the headless PDF print. Empty = discovered from common
  locations and `PATH` names; without any browser only HTML + Markdown are emitted.
- `pythonEnvDir`: where the plugin's private virtual environment lives. Empty =
  `<workspaceDir>/.dsh-paper-translator/python-env`. The **Environment** tab can create it and install
  only the missing packages.
- `pipMirror`: an alternate PyPI index (for example `https://pypi.tuna.tsinghua.edu.cn/simple`).

Other defaults: `maxUploadBytes` 120 MiB (upload/import input cap,
also used by the material library and document workspace uploads), `toolTimeoutMs` 60 min (tool
deadline, configurable 1 min–6 h), `keepJobs` 40 (history jobs loaded at startup).

The document workspace root (`docsRoot`, default `<stateDir>/library/docs`) is a **runtime setting**,
not a bundle config: read it with `GET /api/settings` and change it with `PUT /api/settings
{"docsRoot": ...}`; it is stored atomically in `<stateDir>/settings.json`. A change only affects
documents uploaded/imported afterwards — existing documents keep their recorded workspace, and the
previous roots stay in `docsRootHistory` so old documents remain manageable. The path must stay inside
the workspace and must not overlap `jobs`/`uploads`/`library/files` (in either direction).

Word/Office preview uses the Harness `officeToPdf` service when the surrounding composition provides it.
When it is absent, the preview routes answer `503` and the window falls back to download/external open;
Word documents are always read-only previews (edit them externally and refresh).

`equationRepair`: `vision` (default) rebuilds every display equation from its page crop with the vision
model — up to 4 crops per request, low reasoning, one main pass, a single-crop degradation retry and a
fallback to the validated deterministic extractor LaTeX; crops classified as prose are demoted to text and
translated. `all` is a backwards-compatible alias of the same vision path. `auto` skips the model only
when the deterministic extractor LaTeX is KaTeX-valid, structurally clean and was extracted with
confidence >= 0.9. `text` is the explicit experimental legacy text-reconstruction path. All modes can be
overridden per job; the config default stays `vision`.

`qaMode`: `full` (default) inspects every rendered page with the vision model (4 pages/request, page PNGs
produced by `python/pages_to_png.py`), `sample` inspects the first/middle/last pages plus deterministic
failures, `off` keeps only the deterministic checks. It can be overridden per job.

`maxTerms`: `0` (default) means the model decides how many key terms the paper needs; a positive value
between 4 and 64 is kept as a soft cap for compatibility. Every term costs exactly one `web.search` query.

`reasoningEffort` controls the reasoning budget of plugin LLM calls (glossary, translation, display
equation repair); `''` keeps the adapter default. `inlineReasoningEffort` (default `low`) is a
stage-specific budget for the many short inline-repair requests; display reconstruction keeps the
job-level effort. Effective stage budgets are exposed by `GET /api/health` as `stageReasoning`.

## Job outputs and observability

A job directory contains `job.json` (public snapshot), `extraction.json` (with additive per-block reading
styles and `source.bodySize/bodyLeading`), `assets/` (locked crops +
manifest), `translations.json`, `alignment.json`, `alignment-v2.json` (deterministic sentence
alignment, generator `compare-v2.4`; the sentence/pair source of ReaderModelV2, which itself is assembled
on request and not persisted), `vision-equations.json` (per-equation vision rebuild audit with
`demoted`, `vision` capability and `totals.image_fallback`), `qa-report.json` (deterministic + visual
quality gate with `deterministic.imageFallback` and per-check warnings), `page-images/` (QA page renders),
`translated.html`, `translated.print.html`, `translated.md`, `translated.pdf`, `render-meta.json` and
`notes.json`.

Every job records:

- `result.verification` — automatic read-only contract checks over the job artifacts and the final
  PDF (`extraction` / `job` / `render`); failures are warnings, never a status change (image-fallback
  screenshots / number gaps / pre-existing caption diagnostics stay visible as warnings);
- `result.timings` — `extract / glossary / translate / equationRepair / render / chromium / qa /
  verification / overhead / total` in milliseconds;
- `result.usage` — per-stage token accounting and `emptyOutputRetries` (the main retry-waste signal);
- `result.quality` / `result.qualityGate` — full and compact quality-gate reports, plus `htmlReady`,
  `qaMode`, `equationMode` and `untranslatedIds`; `result.formulaRepair.image_fallback` counts last-resort
  crop images.

Readiness is completion-only: `publicJob.translationReady` / `compareReady` / `readerReady` are true only
when the job is `completed`, the final alignment was written, `translated.html` exists and is not a render
fallback, and the quality gate is not `blocked`; a running job never advertises a ready flag.
`publicJob.phase` ranges over `queued|extract|glossary|translate|inline|equation|render|qa|done|failed`.

Batches are named groups of serial jobs with aggregated progress, verification verdicts and usage;
records persist under `<jobsDir>/batches/` and can be cancelled or resumed after a restart.

When a job is tied to a library document (`docId`), the Host aggregates its **complete deliverables**
into that document's workspace before the job is marked completed: `translated.pdf/html/md` are copied
to `<doc>/output/` (identical content is skipped by sha256), a `output/job-<jobId>.json` record is
written, and the summary lands in `job.result.outputAggregation`. Per-block artifacts stay in the job
directory; aggregation failures are logged and never change the job status.

Margin notes are document-scoped and separate from job artifacts: each note root/child is a JSON
metadata record under `<doc>/notes/<rootId>/` (its uploaded files live in
`<doc>/notes/<rootId>/attachments/`), while its conversation is a real DSH session whose log
(`~/.dsh/sessions/…`) is the authoritative transcript. A note turn receives the bounded
`[article-context]` / `[attachments-context]` blocks described above, and after a successful turn the Host
may update the node title (`titleSource:'summary'`) and fill an empty parent-edge label — both reported
through the NDJSON `naming` frame and `done.naming`. The legacy per-job `notes.json` on job-scoped
notes routes is kept only for the `reader.html` fallback UI.

The document graph lives in `<doc>/graph/`: `graph.json` (nodes/edges/snapshots/warnings), the previous
valid `graph.json.bak`, and content-addressed `snapshots/<sha256>.json`. Node/edge metadata and workScene
are refreshed by the Host after note creation and after each turn; edges also carry the additive relation
`label` (single line, ≤200 code points), written by note creation/`addEdge`, GraphPatch `updateEdge` or the
bounded `POST …/graph/auto-label` helper. The graph can be rebuilt for older
documents by the idempotent `GET …/graph` / `GET …/graph/export` backfill, which only creates missing
nodes/edges (an existing node is never overwritten and a converged graph is not rewritten).

The public evidence tree lives in `<doc>/evidence/`: `tree.json` (entries/refs/links/warnings), the
previous valid `tree.json.bak`, and content-addressed `blobs/<sha256>` for text/binary payloads. Every
note of the document shares the tree; entries are idempotent by content hash and written only through the
Host (HTTP or the agent-scoped evidence tools).

## Contracts and boundaries

- **Single source of truth** — the Host owns jobs, files, reader data, notes, chat, the material
  library, the document graph and the public evidence tree. Client/reader only talk to
  `/paper-translator/api/` and static assets; they never read job files or keep a second state store.
- **Standalone workbench window** — `workbench.html` is a public same-origin static page with no token
  in the URL; it reads data only through `/paper-translator/api/` (same-origin cookie or loopback auth).
  Window geometry and reader toggles live in the host viewer-state cache; that cache is a UI preference
  store, never a second source of truth for documents/jobs. Which paper the window shows comes from the
  process-local active view (below); the URL `doc`/`job` params only serve an older Host without the API.
- **Active view is process-local** — `activeView = {docId,jobId,at,updatedAt,rev}` lives in plugin memory
  only (never on disk, never in localStorage): `GET/PUT /api/active-view`, apiVersion 1, `persistent:false`,
  PUT body ≤4 KiB with id validation, docId primary when both fields are present, null/empty clears,
  `rev` increments, no broadcast. The console is the only writer (opens write it, deleting the shown
  document/job clears it) and the workbench is a read-only follower. A plugin reload or process exit resets
  it to `view:null` — that is the “real reset”; while the process lives, leaving/re-entering the plugin page
  restores the view. An empty view opens the workbench without a document (it shows an empty state), and
  switching papers is always a user action.
- **Authentication** — cookie → per-process token → same-origin loopback fallback; cross-site 403,
  anonymous 401. Tests must not relax these paths.
- **Text layer is the extraction path; scoped vision is allowed** — OCR, screen capture and mouse/keyboard
  automation are not used; headless Chromium only prints PDFs (and renders QA page images). Vision (when
  the configured model route
  accepts image input) is used for display-equation rebuild from page crops, batched per-page QA of the
  rendered PDF, and later structural checks; every vision result is cross-checked with KaTeX /
  deterministic validation and falls back to the validated extractor LaTeX when unavailable. The
  read-only `vision-probe` route stays a diagnostic entry and never rewrites job artifacts.
- **No table rebuild, no Unicode look-alikes** — original crops by index; real LaTeX/KaTeX formulas. A
  display equation whose vision rebuild and deterministic LaTeX both fail may keep its original page crop
  as an auditable last-resort `image_fallback` (quality gate `warn`); this never replaces the normal
  formula path and never bypasses the gate.
- **Data locality** — papers, notes and job outputs stay in workspace directories. External network is
  limited to user-requested paper downloads and the plugin's existing terminology web search.
- **Material-library / workspace safety** — registered paths are workspace-relative and re-checked with
  `ensureInside`; the source route serves only recorded documents; default removal keeps the workspace and
  never deletes the workspace original, while `?workspace=1` deletes only the Host-managed document folder.
- **Document workspace file API** — every path is workspace-relative POSIX inside the document folder,
  re-validated with `ensureInside` **and** realpath checks (including intermediate components); symlinks/
  junctions, reserved internal paths and arbitrary filesystem paths are rejected, and recursive deletes
  never follow links. Listing/reading the plugin-managed `notes/`/`graph/`/`evidence/` trees stays open, but
  writing/deleting/mkdir inside them requires a one-shot file approval (mint → user approve/deny → replay
  with `X-PT-Approval`; pending TTL 5 min, approve→consume 60 s, ≤20 per document, in-memory only); an
  unapproved call is 409 `approval-required` with no side effect. Approval decisions and the executed file
  mutations are appended to the document audit journal. `docsRoot` must stay inside the workspace and must
  not overlap the plugin-managed `jobs`/`uploads`/`library/files` directories.
- **Real note sessions** — each note node maps to its own DSH session created/resumed through public
  session APIs only (no monkey-patching or wrapping Host services); approval is pinned to `never`
  (fail-closed) and cwd is the note root folder under the workspace sandbox. The Host only subscribes
  itself to its own sessions, streams normalized NDJSON (`todo-write` included), filters Host-injected
  context out of visible user bubbles, and keeps the session log as the transcript source of truth (read
  through the Host `state()`/`events()` history API). Titles are deterministic (`titleSource`
  `manual|seed|message|default|summary`): seed/edge-derived, a provisional first message, then a one-line
  summary after every successful turn; manual titles are never overwritten, and a GraphPatch rename updates
  the note JSON title as well (`manual`). A graph deletion tombstones the note JSON
  (hidden by default, `includeDeleted=1` readable; no new messages, no new children); note sessions are only
  archive/unarchived through the Host-native `workspaceController` (reversible, never hard-deleted, session
  logs kept) and those operations are audited. Legacy job-scoped notes
  remain available for the fallback reader.
- **Original-article access is bounded and scope-local** — a note turn gets a bounded `[article-context]`
  block (≤2200 UTF-8 bytes) built from the newest completed translation's ReaderModelV2, and the article
  itself only through the four agent-scoped `article_*` tools of its own note; a document without a
  completed translation yields no block and `{ok:false, reason:'article-not-ready'}` tools (never an
  exception, never fabricated text). The HTTP article routes are read-only and return outline/slice
  metadata plus the exact injected slice, never whole block bodies; the tools are registered on the note
  agent only, never globally.
- **Attachments stay inside the note root** — uploaded files are written to the note root's
  `attachments/` directory (name sanitized and capped, ≤20 files per root, ≤ `maxUploadBytes` each),
  surfaced by the notes `attachments` routes and injected as a bounded `[attachments-context]` (≤1200
  bytes); the user message text is never rewritten. They are ordinary workspace files readable by the
  note agent's own file tools, not a second storage backend.
- **Document graph is host-authoritative** — only the Host writes `<doc>/graph/`; note agents submit
  schema-validated GraphPatches through the agent-scoped `graph_patch`/`graph_query` tools (registered on
  the note agent only, never globally) or the HTTP patch route, and both share one validation/apply path.
  An agent may only mutate its own subtree (403 `graph/forbidden`); HTTP patches are document-scoped user
  paths. Edges carry the delta actually exchanged with the child plus base/child snapshots, workScene
  before/after, transition and checksum; they also carry the additive single-line relation `label`
  (written on `addEdge`/note creation, GraphPatch `updateEdge`, or the bounded
  `POST …/graph/auto-label`; the parent-chain context prints `关系: <label>` before the delta);
  parent/branch edges stay acyclic, reference edges may cycle.
  Deletion/removal/reparenting are tombstones (never physical deletion): a node with visible children is
  refused unless `cascade`/`prune`-keep is explicit, `restoreNode` clears the tombstone (removed edges are
  not resurrected), and removal/reparent tombstone the old structure edge while appending a new one. A
  unified visibility rule hides tombstones from every read/UI path by default (`includeDeleted=1` returns
  them); writes to tombstones are refused and `syncNode`/backfill keep a tombstone consistent with its note.
  Every user/agent mutation appends to the append-only `<doc>/graph/audit.jsonl` (2 MiB rotation, newest 3
  segments kept; `GET …/graph/audit` reads the live segment; the GraphPatch response carries `auditId`);
  the read-driven backfill only creates missing nodes/edges (never overwriting an existing node and never
  rewriting a converged graph). Corrupt/unknown `graph.json`
  restores from `.bak` with a warning or quarantines itself as `graph.corrupt-<ts>.json` — it is never
  silently discarded (a `.bak` rollback can revert recent tombstones, while the audit journal is unaffected).
- **Evidence tree is host-authoritative** — only the Host writes `<doc>/evidence/`; note agents submit
  content-addressed entries through the agent-scoped `evidence_add`/`evidence_query`/`evidence_link`
  tools (registered on the note agent only, never globally) or the HTTP routes, and both share one
  validation path. Entries are idempotent by content hash (existing blobs are not rewritten; a missing
  blob is restored), binary/image payloads are read back as base64, and the tree is isolated per document
  (`ensureInside(<doc>/evidence)`, no arbitrary paths). Corrupt/unknown `tree.json` restores from `.bak`
  with a warning or quarantines itself as `tree.corrupt-<ts>.json`; citations only check reference
  existence (known/unknown) and never force the model to cite.
- **Skills are plugin-internal and host-authoritative** — the runtime store (`<stateRoot>/skills/skills.json`
  + `.bak`) is the only editable source of truth; the bundle `skills/` folder is a read-only first-run
  seed and is never written back. Skills are injected only into the plugin's own note sessions through the
  plugin's own `note-sessions` context provider (no Host service wrapping/proxying, no global builtin), never
  into the Harness global skill catalog, and never into the translation pipeline. `base` skills are injected
  every turn; `workflow` skills only in code mode, selected per turn through `skills[]` (omitted = all
  enabled, `[]` = no workflow skill, explicit subset = those ids; ≤20 after dedupe; the legacy `skill` id is
  mutually exclusive with `skills`). Injection is full-text with no character/token budget and
  no truncation (`budget.maxChars:0` = unlimited, `clipped:false`), and same-state preview and real
  injection are byte-identical. Skills can be created/edited from the console skill dock, the workbench
  skill tab and the note composer's “＋ 新建技能…”; store limits are disk-safety caps only.
- **Reading typography is a client readability correction** — the reader/workbench/translated/print outputs
  share one canonical serif stack (Latin faces then the installed Regular `"Noto Serif SC"` CJK face and
  fallbacks; the legacy heavy-only Source Han serif and STSong are no longer stack entries, and no network
  fonts are loaded). Blocks whose rendered text contains CJK get a 1.42×font-size line-height floor
  (source/target columns judged independently, sentence spans included, placeholder heights use the same
  effective line height); non-CJK blocks keep the extracted style line height. This changes neither the
  extraction artifacts nor the ReaderModelV2 contract. The PyMuPDF fallback PDF only picks Regular CJK font
  files (static Noto Serif SC Regular first, simsun/Songti fallback) and skips any heavy/black/ultrabold
  candidate, including an explicit override.
- **Console app shell and window opening** — the console is a full-height app shell that never scrolls the
  page: topbar + in-page paper viewer (primary surface, with a draggable `.pt-split` source/translation
  divider persisted in `pt.splitRatio`) + collapsible bookmark sidebar
  (素材库/翻译选项/任务与队列/技能坞) with 240ms open/close, focus-mode give-way, 280–880px resizable width
  (default 420, double-click/Home resets, persisted in `pt.sidebar.*`), and an overlay drawer below 900px.
  A library click/history open opens the in-page viewer; “在工作台窗口打开”/“工作台窗口”/“写随笔” use one
  single-attempt helper; when the in-page viewer is empty the topbar button opens the workbench without a
  document (the workbench shows its empty state and follows the active view) instead of the first library
  document. The console is the only writer of the process-local active view and restores it on remount.
  The “new tab” button and its helper were removed (the preview tab keeps only the
  embedded iframe). DSH Desktop (Electron UA or `window.dshDesktop`) hands http(s) `window.open` to
  the system browser and returns null — Desktop makes exactly one call and treats null as success (no
  retry, no false “popup blocked”, no in-page fallback); web profiles make one popup attempt and only a
  blocked popup falls back in-page with the toast.
- **Readiness and quality gate** — a job is readable only when it is `completed`, the final alignment was
  written, `translated.html` exists and is not a render fallback, and the quality gate is not `blocked`;
  running jobs never expose ready flags and never auto-open a half-finished reader. The `qa` stage always
  runs deterministic checks and (when a PDF, an image-capable route and `pages_to_png.py` are available)
  batched vision page inspection; `blocked` keeps the reader closed with reasons + a retry action, `warn`
  stays readable with an issue summary, and QA exceptions degrade to `warn` — never a failed job and never
  a fake `passed`. Issues are written to `qa-report.json`, `result.quality` and the job log.
- **Cross-window consistency is invalidation-only** — both windows announce `{kind,at}` on
  `BroadcastChannel('paper-translator')` after mutations (library/jobs/settings/skills/translate-prefs/view)
  and re-read the Host snapshot; `storage`/`focus`/`visibilitychange` are fallbacks and 1.5s/8s polling is
  the last resort. The channel never carries business truth (the current paper is the Host active view, not
  a channel payload). Translation options are one shared localStorage
  key (`pt.translateOpts={targetLang,maxTerms}`) initialized from `health.defaults`; the Host stays the
  only business source of truth.
- **Duplicate translation is rejected per document** — while a queued/running job exists for the same
  docId or resolved sourcePath, `POST /api/jobs` returns 409 with `existingJobId`; settled jobs allow
  re-create and batch resume is unaffected. The guard is reserved synchronously (guard + `jobs.set`
  without an intervening `await`, rollback on job-dir failure) and only guarantees safety within one
  process. Both clients show “该论文已在翻译中” and select the existing job instead of a raw conflict.
- **Per-job deletion** — `DELETE /api/jobs/<id>` only accepts settled jobs (queued/running must be cancelled
  first, 409); it removes the record and the job directory (symbolic links are not followed), clears batch
  references to that job id while keeping `sourcePath`, and never touches the document workspace's already
  aggregated outputs or `library.json`. The console shows the delete action only for settled rows behind a
  confirmation, clears the viewer if it showed that job, and refreshes the queue.

## Development, tests and CI / 开发、测试与 CI

Repository layout: `index.js` + `lib/` (Host: jobs, library, reader model, notes, graph, evidence, skills,
article access, naming), `client.js` (console), `assets/` (workbench, reader, graph console/window, shared
renderer), `python/` (PyMuPDF extraction + renderer), `tools/` (mocked offline tests and CI helpers),
`.github/workflows/` (CI + publish), `docs/` (environment contract and index).

```bash
npm test                # = node tools/run-tests.mjs (mocked offline suite)
npm run hygiene         # repository hygiene gate (no real papers, machine paths or secrets)
npm run workflows       # GitHub Actions YAML lint
npm run pack:check      # npm pack --dry-run audit of the published tarball
npm run ci              # all of the above
```

- `node tools/run-tests.mjs` runs the explicit test manifest (currently 16 mocked/offline tests) serially
  and reports one aggregate exit code; pass a substring (`node tools/run-tests.mjs graph`) to run a subset,
  or run a single file directly (`node tools/test_graph.mjs`). `PT_REQUIRE_ALL_TESTS=1` is the strict CI
  mode: a manifest test that is missing from the checkout fails the run instead of being skipped.
- Only `tools/test_pipeline.mjs` is excluded on purpose: it needs a real local Python + PyMuPDF/Chromium
  toolchain and an external paper, so it is covered by the live pipeline smoke test instead. Every other
  test is self-contained: `tools/test_host.mjs` prefers the workspace paper when present (`PT_TEST_PDF`)
  and otherwise falls back to the bundled synthetic fixture `tools/fixtures/sample-paper.pdf`, so it runs
  offline inside the checkout and in CI.
- The suite is mocked/offline: Node built-ins, temp directories, bundled fixtures and fake services only —
  no DSH Host, browser or model call is required.
- CI (`.github/workflows/ci.yml`) runs on every push/PR with a Node 20 / 22 / 24 matrix: workflow-YAML lint,
  `node --check` over every tracked `.js`/`.mjs`, `python -m py_compile` over `python/*.py` + `tools/*.py`,
  the mocked suite in strict mode, the repository hygiene gate and the npm tarball audit.
- Publish (`.github/workflows/publish.yml`) runs on `v*` tags (a manual dispatch also runs the checks and
  publishes only when its `publish` input is literally `publish`): it verifies that the tag
  equals `v` + `package.json` version, runs the same tests/hygiene/pack checks, then publishes with
  `npm publish --provenance --access public`. When the `NPM_TOKEN` secret is missing it prints a skip notice
  and still succeeds (the checks ran); add the secret and re-run to publish. The first published version is
  1.10.0, so the tag must be `v1.10.0`.
- `assets/reader-sample.json` is a **fully synthetic demo sample** (a 2-page fictional paper with job id
  `paper-20260101000000-demo01`) used by `reader.html?mock=1`; it contains no material from any real
  publication. The repository ships no user papers, jobs or notes.
- `tools/ci/check-repo-hygiene.mjs` scans tracked files for real-paper/job traces, absolute machine paths
  and credentials; `tools/ci/check-pack-contents.mjs` asserts the npm tarball contains only the intended
  files. Both run in CI, so a leak fails the build.
- Real-Host API/UI verification and headless-browser checks are one-off batch artifacts kept under the
  development workspace's `tmp/` tree (not shipped in the package); user/OS-level visual acceptance
  remains manual.

## Known limitations

- PyMuPDF is not bundled with DSH; the configured interpreter must provide it.
- The final PDF needs a local Chrome/Chromium/Edge. If unavailable, the renderer's fallback PDF is kept
  (inline math approximated); the Chromium path is the intended output.
- Display equations carry a best-effort, KaTeX-validated LaTeX string; heavily garbled text-layer
  geometry or complex multi-line derivations can be imperfect, but are never replaced with Unicode.
- Inline math comes from font/geometry conversion; heavily stacked inline fractions may be linearised.
  Scanned/image-only or encrypted PDFs need OCR and are not supported (hard failure with diagnostics).
- Per-block reading styles are additive best-effort metrics derived from the text layer. Known extraction
  defects still affect some PDFs: a two-column PDF with a very narrow (~10 pt) gutter can be detected as
  one column and interleave the columns (on such a page adjacent-column text can leak into a reference
  block — that block is not translated and never counts as untranslated prose, but the leaked body text
  has no translation). Reference sections are partitioned by heading/continuation rules (a body-size
  "References" label is recognised and false headings inside the list no longer end the section); they are
  not translated unless `translateReferences=true`. Equations are forced to centered style and references
  to left alignment.
- Tables are deliberately embedded as the untouched original crop (translated captions only).
- An untranslated paper can only be read as its source PDF (plus an empty translation side); there is
  no LLM preview or per-segment translation before a job exists. Word documents can be viewed/previewed
  but are not translatable (translation jobs only accept PDF).
- Real note sessions need the Harness `sessionController`/`approval` services; if the surrounding
  composition does not provide them, note creation reports `session.error`/503 instead of faking a
  session. Approval is always pinned to `never` in this version (fail-closed; there is no approval-card
  UI), so out-of-workspace tool actions are rejected immediately. Note sessions are visible in the
  Harness session list, but “open in Harness” only returns the Host origin — deep links are gated.
- Each note node's transcript is derived from the Host session log (read through the Host
  `state()`/`events()` history API; the returned list is capped at the last 300 rows by default — one
  message can map to several tool/todo/turn-end rows, so this is roughly 150 messages — with a hard 800
  request cap; the `header` carries the history `{cursor}`; there is no `hasMore`/paging parameter, so
  older history is unreachable). `request-header` (tool list) usually appears on a session's first turn and
  the Host emits it again with `reason:'change'` when the tool set changes. Note titles are deterministic
  (seed/edge first 40 characters, a provisional first user message for still-auto nodes, then a one-line
  summary after every successful turn); legacy placeholder
  titles (`随笔 <time>`/`新随笔`/`随笔节点` without `titleSource`) are migrated lazily on the first notes
  list/detail read (atomic write-back, best-effort graph sync, idempotent, write failure only logs), and
  `manual` or already-tagged titles are never touched. The workbench creates notes without an explicit
  title (the host derives it from the seed/edge), so auto-naming works again. Graph deletion
  tombstones the note (hidden from list/tree by default, `includeDeleted=1` readable; no new messages or
  children; restore clears it); delete/restore/move/remove-edge/relabel actions are available from the
  notes graph console and the graph tab. The notes list/detail responses carry a derived
  `archived:boolean` (one Host archive-set read per request; a missing/unreadable registry reads
  `false`, the flag is never written to note JSON) which the graph uses for the “归” badge. Session
  archiving (archive/unarchive, never
  hard delete) is available over the HTTP API; there is no hard-delete path and no workbench archive
  button yet. Note JSON mutations (create child/title/tombstone/restore/reparent/touch) run as per-note
  read→modify→write transactions in-process (atomic tmp+rename, bounded transient-FS retry, different notes
  still parallel; cross-process writers are a theoretical gap). Notes and their sessions are retained under
  `<doc>/notes/` and `~/.dsh/sessions/`; deleting a
  document workspace does not clean up its Host session logs (they remain in the Harness session list).
- The document graph reuses the note-agent permission envelope: graph tools are agent-scoped and an agent
  may only mutate its **own subtree** (403 `graph/forbidden`; HTTP user patches remain document-scoped).
  Every edge operation is anchored on `from`; **structure edges** (parent/branch/selection/quote/embed/reply,
  `addEdge` defaults to `reply`) additionally require `to` in the same subtree (details
  `actorNoteId/from/to/type`), while `reference` edges may cross subtrees; `removeEdge` needs either endpoint
  inside the subtree. Per-node capability tokens are not implemented yet (R4.6 followup). A GraphPatch
  `updateNode {title}`
  writes both the graph and the note JSON title (G11 fixed, `titlesSynced`); if the note write fails it is
  only logged so the already-committed graph patch is not rolled back. Tombstoned nodes refuse writes.
- **Graph audit is a write precondition**: the per-op audit intent is appended to
  `<doc>/graph/audit.jsonl` before `graph.json` is saved. An audit failure aborts the patch with 503
  `graph/audit-unavailable` and leaves graph.json/note JSON unchanged (details:
  `docId/op/ops/actorKind/actorNoteId/requestId/auditIds/rollbackAuditId/cause`); a save failure appends a
  best-effort `audit/rollback` (reason `graph save failed`) and rethrows the error carrying
  `auditId`/`rollbackAuditId`; `auditId` is returned only after the commit. A missing audit backend is
  tolerated only for legacy/test compositions (warning, `auditId:null`). The journal rotates at 2 MiB and
  keeps the newest 3 segments; `GET …/graph/audit` reads the live segment only, so rotated segments are not
  readable over HTTP (no audit GC). The 503/rollback paths are covered by mocked tests
  (`tools/test_graph.mjs`); the real-Host verification proved the ordering behaviourally via disk mtime
  (audit ≤ graph.json 6/6) because a failing audit backend cannot be injected without changing product state.
- `GET …/graph` and `GET …/graph/export` run the idempotent backfill, which only creates missing
  nodes/edges — an existing node's workScene/title/sessionId/updatedAt is never overwritten and a converged
  graph is not rewritten (no-op reads do not write `graph.json`); node/edge/query reads do not run
  backfill. `graph/query?start=` returns 404 `graph start node not found` for a deleted/unknown start by
  default and BFS filters deleted/dangling (`includeDeleted=1` returns tombstones); a deleted note whose
  graph node is still visible is healed into a tombstone on backfill (warning, no audit).
  graph node/edge limits are 500/2000 and snapshots are content-addressed; a sync reuses the current snapshot
  when the node's content signature (title/kind/workScene) is unchanged and its index entry still exists, and
  unreferenced snapshots are GC'd before every graph write (newest 8 per node, ≤600 total, reference set =
  node snapshot ids + edge base/child snapshots, files deleted, graph warning only). Tombstones keep their
  referenced snapshots/edges and still count against the quotas; tombstone/audit-segment/orphan-session
  cleanup (plus a cleanup dialog) is a separate later batch and is not implemented, and the real-scale
  reuse/GC behaviour is covered by mocked tests only. A `.bak`
  recovery can revert recent tombstones while the audit journal keeps the record. Note JSON writes are
  serialized per note in-process; cross-process writers on the same note remain a theoretical gap (no
  cross-process file lock). The graph tab is a real
  visualisation (whole-graph layout, inspector with recent-audit panel, traversal,
  rename/delete/restore/move/remove-edge mutation UI, show-deleted tombstones, full-window overlay,
  search/root filter); every mutation uses the existing GraphPatch route and audit, and drag-to-reparent
  is deliberately not implemented (parent picker instead). Real drag/zoom/overlay feel and the 500/2000
  limits at real scale are user acceptance / not constructed (the 140/500-node timings
  are one-off instrument measurements).
- **Article access is bounded and best-effort**: the article index is derived from the newest completed
  translation's ReaderModelV2 (completion/deletion invalidates it), so a paper without a completed job has
  no `[article-context]` and every article tool answers `article-not-ready`. `article_read`'s `page`
  starts at that page's first block and continues forward (it is not a page filter), and a quote-only seed
  beyond the block text cap can resolve to no slice (`matchedBy:'none'`). The HTTP routes never return
  whole block bodies.
- **Note attachments**: ≤20 files per note root and ≤ `maxUploadBytes` per file; uploads are one file per
  request (raw body + `?name=`), names are sanitized and same-name overwrites. Listing/URLs reuse the
  read-only document file-content route, so a file deleted from disk disappears from the list. The
  `[attachments-context]` block is capped at 1200 bytes and is omitted entirely when the note has no
  attachments; the user message text is never rewritten.
- **Auto naming and edge labels are best-effort**: after a successful turn the Host makes up to two bounded
  model calls (node title, empty parent-edge label) with short timeouts; a failure falls back to a
  deterministic one-line title/label and never blocks the turn or `done`. `titleSource:'manual'` titles are
  never overwritten, an unchanged title reports `unchanged`, and empty edge labels may stay empty when the
  label call fails.
- **Graph console and pop-out window are clients, not a second backend**: creating a node posts the notes
  route and then runs the node's first turn, so it needs a working model route like any chat turn; an empty
  relation label may stay empty until the child's next successful turn or `POST …/graph/auto-label`. The
  pop-out window follows browser popup rules and shares changes through `BroadcastChannel`; a blocked popup
  leaves the in-tab console usable. Canvas drag/zoom/overlay feel remains user acceptance.
- **Reference chips are best-effort navigation**: `[ev:]`/`[[block:]]`/`[[file:]]`/`[[note:]]` only work when
  the target exists (unknown ids render as text or a copy-id hint); `[[block:]]` needs a translated document
  and a successful `PTCompare.focusBlock`, and file previews reuse the read-only file-content route, so
  paths outside the document workspace fall back to a copy-path notice. Assistant text is always built with
  DOM nodes — model output is never assigned as HTML.
- The evidence tree reuses the same note-agent permission envelope: evidence tools are **document-scoped**
  (any note agent may add/query/link any evidence of that document and link any note), and per-node
  capability tokens are not implemented yet (R4.6 followup). `MAX_ENTRIES=2000` / `MAX_REFS=200` limits
  exist in code but have no automated boundary assertions yet (E6 followup; not presented as tested).
- Evidence query searches metadata plus small text bodies only (kind quote/note/derived/web and blob
  ≤128KB); larger text and binary payloads are metadata-only. Entries are not LLM-extracted from the paper
  automatically in this version — evidence is added through tools/HTTP or “add from selection”. Binary and
  image payloads are returned as base64 (text stays utf8); the evidence tab interactions are browser-gated.
- Word/Office preview needs the optional Harness `officeToPdf` service; without it the preview routes
  return `503` and the file can still be downloaded/opened externally. Preview caches live under
  `<stateRoot>/library/previews/` and `<doc>/output/preview/`; a changed file gets a new cache key.
- Document workspace files and the file panel are Host-managed only: there is no embedded editor, no
  file rename/move UI, and the reserved bookkeeping files (`doc.json`, `source/link.json`,
  `output/job-*.json`, `output/preview/**`) are hidden from the browser. The plugin-managed trees
  `notes/`, `graph/` and `evidence/` are readable/listed (`bookkeeping:true` entries with an
  “internal data / edits require approval” badge) but every write/delete/mkdir inside them needs a
  one-shot user approval (mint → approve/deny dialog → replay with `X-PT-Approval`); pending approvals are
  process-memory only (a plugin reload drops them, re-approving is cheap), unapproved calls are 409
  `approval-required` with no side effect, and approved executions are audited. The gateway is a guard for
  internal data, not an editing surface: normal note/graph/evidence changes still go through their own
  APIs/GraphPatch.
- The continuous structured reader is a reading view, not a synchronized block editor: the two columns
  scroll independently and are never aligned, so counterpart sentences can be far apart vertically
  (hover marks them on both sides, possibly off-screen). Structure is restored at block level from the
  extraction style — paragraph-level bold/italic runs are not preserved verbatim, and tables stay as the
  original crops (never rebuilt). Approximate 1:N/N:M groups are marked; low-confidence alignment is never
  presented as 1:1; `N:1` is grouped under `N:M`; untranslated/one-sided blocks are badged and never painted
  as a pair. Long documents render in lazily mounted 24-block segments per column (there is no window
  recycling, so scrolling through a whole paper accumulates DOM nodes as segments and KaTeX hydrate;
  placeholder heights are estimates and the scrollbar total adjusts while scrolling). Hover/click/splitter
  feel, running→finished refresh and reading-position preservation require user acceptance. Printing renders
  and hydrates everything first, but the **two columns are not side-by-side on each printed page**: Chrome
  fragments the very tall two-column grid by column (source pages first, translation pages after) — a known
  followup, not a silent pass.
- The reader requires `ReaderModelV2` (`version:2`): a v1 payload gets a readable “outdated reader data”
  state in `reader.html` and the workbench falls back to the `reader.html` iframe for 404/409/v1/mount
  failures. The failed-job → `reader.html` fallback path is covered only by static/HTTP-mock evidence (no
  real failed job with a usable translation exists to trigger it).
- Vision equation rebuild and the visual quality gate require a model route that declares image input
  and a working `python/pages_to_png.py`; when either is unavailable the equation stage falls back to the
  legacy text-reconstruction *auto* policy with `vision_available=false` (empty `vision-equations.json`
  report) and QA degrades to deterministic checks only (`warn`, an explicit `vision.skippedReason`).
  Visual QA issues are advisory (`warn`, never `blocked` by themselves); real
  visual quality (formula readability, page defect judgement) still needs user acceptance, and the
  headless/HTTP evidence does not replace it. A display equation that ends as `image_fallback` is a
  `warn`, not a clean pass: its crop is embedded and counted in `vision-equations.totals.image_fallback`
  and the diagnostic contract checkers may still report it (screenshot reference / `data-latex` coverage).
- The translation-integrity predicate deliberately excludes verbatim-like extraction artefacts
  (pseudo-code lines, figure/table legend rows, pure math fragments, link/DOI/arXiv lines,
  author/affiliation lines, reference author lists/continuations, table-cell leaks/numeric dumps and
  model-label rows) from the untranslated denominator; normal paragraphs and word-shaped headings
  (section-numbered short titles, ALL-CAPS section titles, colon/comma titles, version-labelled titles)
  stay countable, pure abbreviation clusters (`NSP MNLI NER`, `NLI`) and numeric model/dataset labels stay
  excluded, the excluded count is reported as `verbatimExcluded` and the gate uses the same predicate, so
  denominator changes between runs are explainable but not silently hidden.
- The quality gate intentionally keeps `translated.html`-missing and renderer-fallback documents
  unreadable (`blocked`); this is a product decision, not a bug. A `blocked` job stays completed and its
  artifacts remain on disk for inspection, and the reader offers an explicit
  “仍然阅读译文（质量警告）” path that keeps the warning banner visible.
- The failed-job → `reader.html` fallback path shares the reader-fallback statement above; compare rendering
  errors also fall back to the reader.
- A very tall portrait figure can occupy most/all of one A4 page; the layout never rotates it to fit.
- One job runs at a time (the rest queue) to keep local CPU and API use bounded.
- Glossary web verification is best-effort: search providers differ by deployment, every term gets one
  merged query, and terms with no usable source are kept with empty `sources` (no confidence/status badge
  is shown). The model decides the term count by default (`maxTerms: 0`); a 4–64 value is only a soft cap.
- The legacy reader note chat (job-scoped `notes.json` + `/api/jobs/<id>/notes…`) is an isolated reading
  sub-context, not a second main agent. The per-message “read main-session recent memory (read-only)”
  permission may be refused by the Harness session surface; the assistant then explicitly reports that
  no main-session context was provided. New workbench notes use real document-scoped sessions instead.
- The reader's right-click menu is a custom menu (the browser native context menu cannot be extended
  by a page); it keeps copy/quote/select-block actions plus “add note / ask about this”.
- Legacy notes are stored per job in `notes.json`; note delete is available over the API but the reader
  currently exposes create/edit/child/reply, not a delete button. Document-scoped notes live in
  `<doc>/notes/<rootId>/`; the notes graph console and the graph tab expose soft
  delete/restore/move/remove-edge/relabel actions, and there is no
  hard delete: notes/sessions can only be archived/unarchived through the native session API.
- The workbench right-click menu is a custom DOM menu on the reader view (the browser native context
  menu cannot be extended by a page): five fixed actions with the semantics above; right-click inside an
  embedded PDF/Word iframe cannot be intercepted by the page (browser security boundary, gated), while the
  reader view and preview-return pages support it. Below ~900px width the right sidebar is hidden by
  the existing responsive rule (by design).
- The runtime skill dock is a plugin-internal feature, not a global skill manager: it edits only the
  plugin's own `<stateRoot>/skills/skills.json` (≤200 skills, content ≤200000 chars each, ≤32 references of
  ≤40000 chars, store ≤8 MiB — disk-safety caps, not injection caps), does not edit skill `references`
  (seed references are preserved read-only), and its injection preview shows the full text for the chosen
  mode with “已注入 N 字符 · 无上限” and supports the same multi-select semantics as a real note turn
  (auto/empty/subset; an older Host gets a legacy `{mode}` preview fallback with a notice). Injection
  itself has no character budget and is never truncated. Corrupt-store recovery and
  concurrent writes are covered by mocked tests only; the real
  store is not destructively tested. The legacy reader code chat still loads at most one skill per turn.
- Reading typography is a readability correction, not extraction truth: blocks whose rendered text contains
  CJK get a 1.42×font-size line-height floor (a low extracted line height is displayed taller) while
  non-CJK blocks keep the extracted line height. On machines where only a variable Noto Serif SC face is
  installed, Chromium's PDF backend can embed CJK text as Type3 outlines (text stays searchable and looks
  Regular, but the PDF file grows); the PyMuPDF fallback PDF is not the default Host path and embeds a
  Regular CJK face (never a heavy/black cut).
- The console sidebar and window opening are UI behaviour, not a second state backend: sidebar
  open/tab/width lives in localStorage (`pt.sidebar.*`), focus mode only collapses the sidebar, and the
  in-page viewer is the primary reading surface. On DSH Desktop the plugin cannot observe whether the
  system browser actually opened the window — it makes exactly one `window.open` call and treats the
  shell's null return as success by design. Real Electron hand-off visuals, OS window management,
  multi-monitor placement and pixel-level visual preferences remain user acceptance.
- Cross-window consistency uses invalidations, not a push API: `BroadcastChannel('paper-translator')`
  messages carry only `{kind,at}` and every receiver re-reads the Host; `storage`/`focus`/`visibility`
  and 1.5s/8s polling are fallbacks. There is no SSE/WebSocket channel. The current paper is the Host's
  process-local in-memory active view: a plugin reload or process exit clears it, nothing is persisted to
  disk or localStorage, and the workbench is a read-only follower. The duplicate-translation guard
  is per-process only (multiple Host instances sharing one workspace are not supported) and batch-entry
  status is recomputed from the remaining jobs; a real batch resume/guard combination is covered by
  mocked tests only.
- The standalone window is optional: the console works fully with the in-page viewer. It relies on the
  Desktop shell handing http(s) URLs to the system browser (null return = success) or on a same-origin
  popup on the web; web profiles fall back to the in-page viewer only when the popup is blocked. The
  window follows the Host process-local active view (and shows an empty state when no paper is open);
  the right-rail dock alternative is reserved but not implemented. The workbench right sidebar implements the
  file panel, the document-scoped note panel (chat + graph console split with create node/edge and
  「拉出」, selected-node DSH chat/stream/stop, Todo dock, previewable `present` file cards, composer
  attachments, self-growing composer, open-in-Harness, chat/code mode switch, multi-select workflow skill
  picker, `skill-context` chip, `naming` title refresh), the graph panel
  (whole-graph visualisation with node/edge inspector, traversal, create node/edge, rename/delete/restore/
  move/remove-edge/relabel, show-deleted tombstones, recent-audit panel and full-window expand), the
  evidence panel (summary/search/
  add-from-selection/export/list/detail + clickable citations) and the skill dock (list/editor/restore/
  multi-select injection preview); real user visual interactions remain gated user acceptance.
- Real window/OS behavior (DSH Desktop system-browser hand-off, popup/user-gesture scheduling,
  OS-level resize/maximize, multi-monitor geometry, popup-blocker experience, in-window reader
  hover/click/splitter drag feel, 401 banner visuals) is user/OS behaviour, not covered
  by headless browser automation; the Electron path is simulated via UA/`window.dshDesktop` and a
  single-call assertion.
- `workbench.html` (like `reader.html`) is a public static page: it carries no private data but sets no
  frame-ancestors restriction, so a hostile page could embed it and induce clicks on its buttons; APIs
  still require same-origin request metadata.
- `workbench.css` / `workbench.js` / `workbench-notes.css` / `compare.css` / `compare.js` /
  `doc-reader.css` / `doc-reader.js` / `graph-view.css` / `graph-view.js` / `graph-console.js` /
  `graph-window.js` / `notes-refs.js` / `skill-picker.css` / `skill-picker.js` are served with a 24h cache
  while HTML entry points (`workbench.html`, `reader.html`, `graph-window.html`) are `no-store`; the HTML
  references currently carry `?v=20261128-pt15` — bump them when changing those assets.
