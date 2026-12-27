# Paper PDF Translator — detailed reference

English | [简体中文](DETAIL.zh.md)

[Back to English README](../README.md) · [中文入口页](../README.zh-CN.md) · [Platforms](PLATFORMS.md) · [Environment](ENVIRONMENT.md)

This is the full reference for the plugin. The [README](../README.md) is the landing page; this
document keeps the capability detail, the architecture, the HTTP API surface, the configuration,
the data layout, the contracts and the known limitations in one place.

## Contents

1. [Formula-aware extraction](#formula-aware-extraction)
2. [Web-verified terminology](#web-verified-terminology)
3. [Translation with integrity audit](#translation-with-integrity-audit)
4. [Equation repair and quality gate](#equation-repair-and-quality-gate)
5. [LaTeX rendering and PDF](#latex-rendering-and-pdf)
6. [Material library and document workspace](#material-library-and-document-workspace)
7. [Continuous bilingual reader](#continuous-bilingual-reader)
8. [Document-scoped notes](#document-scoped-notes)
9. [Persistent file memory](#persistent-file-memory)
10. [Document graph and evidence tree](#document-graph-and-evidence-tree)
11. [Runtime skill dock](#runtime-skill-dock)
12. [Model settings and API keys](#model-settings-and-api-keys)
13. [Architecture](#architecture)
14. [HTTP API surface](#http-api-surface)
15. [Configuration](#configuration)
16. [Data directory layout](#data-directory-layout)
17. [Job outputs and observability](#job-outputs-and-observability)
18. [Contracts and boundaries](#contracts-and-boundaries)
19. [Reference and context markers](#reference-and-context-markers)
20. [Platforms](#platforms)
21. [Known limitations](#known-limitations)
22. [Development, tests and CI](#development-tests-and-ci)

## Formula-aware extraction

PyMuPDF extracts per-page text geometry; paragraphs are merged in reading order, display equations
are detected from math fonts/geometry with a two-tier font classification (strong math evidence
first; the TeX Gyre / Latin Modern / STIX Two Text families are protected as text faces), page
rotation and intrinsic crop orientation are recorded, and the emitted LaTeX is ASCII-only and
validated with KaTeX.

The extraction also emits an additive per-block **reading style** (size ratio, weight, italic, align,
first-line/left indent, line height, paragraph spacing, list kind/marker) plus `source.bodySize` /
`source.bodyLeading`; the Host turns that into ReaderModelV2 without ever changing block order, text
or kind.

**Table of contents.** A TOC page is a grid of `number title .... page` rows; merging it as one
paragraph (or leaving the right-aligned page numbers as stray numeric paragraphs) made the translated
document unreadable. TOC pages are now reconstructed deterministically into one `toc_entry` block per
row: `text` is the translatable title only, while `number`, `level` and `toc_page` (the printed page
number) are structural fields that translation never touches. The renderer prints a leader-dotted TOC
row (title, number, page) and the reader keeps the same fields. Multi-column TOCs are read column by
column and wrapped titles are folded into their entry.

**Float false positives.** A caption is only recognised from a real caption label (`Table 2.1: ...`,
`Figure A.3 — ...`), never from a body paragraph that merely starts with a table reference
("Table 2.1 shows the sizes ..."); a paragraph swallowed by a heuristic table crop lost its translation
and became an untranslatable image. Heuristic table regions must also look like rows of short cells
(not wrapped body prose), and clusters of tiny filled rectangles behind running text (inline code
highlights) are not figure artwork.

**Original assets fixed by index.** Every figure/table is cropped once at ~300 dpi (a figure crop is
the union of the vector artwork above its caption; a table crop widens to the detected table rules;
both keep the original pixels only). Crops are copied to `assets/locked/asset-NNN-*.png` and indexed
in `assets/manifest.json` (`index, id, kind, bbox, width, height, orientation, rotation, sha256`);
the renderer inserts the untouched original by `asset_index`. Tables are **never rebuilt** from
translated cells. No OCR is used: the text layer stays the primary extraction path, and vision is
used only for display-equation rebuild and page QA.

## Web-verified terminology

A deep-read pass over the title, abstract, headings and opening paragraphs lets the model decide the
key terms and their count (`maxTerms: 0` by default; a 4–64 value is only a soft cap for
compatibility). Each term gets exactly **one** `ctx.web.search` query, a refiner pass reconciles the
evidence, and every item carries `term / translation / domain / definition / usage /
sources[{title,url}]` (source titles are cleaned to plain text). The appendix and the UI show exactly
these six columns; confidence and status badges are not produced. `health.glossaryApi` publishes the
contract.

## Translation with integrity audit

Blocks are translated against the verified glossary in batches. By default there is no batch budget
(`batchChars: 0` / `batchBlocks: 0` = unlimited) with `8` concurrent requests; a conservative cap can
be set in the Models tab. A failed or incomplete
batch is retried by splitting it down to single blocks with a larger output budget and a bounded
request budget (`max(2, 2×blocks)`); only blocks that still fail keep their source text, each with an
honest warning.

Formulas, citations, numbers and URLs are protected behind placeholders. A translation that loses a
placeholder is retried and, if it still fails, falls back to the source block so math is never
silently destroyed. After the text batches, every block that passes the shared
`isProseTranslatableBlock` predicate is audited (empty / still the English source / still a
`\(\mathrm{...}\)` prose wrapper / no target-language characters for CJK targets). Pseudo-code lines,
figure/table legend rows, pure math fragments and non-prose extraction residues (link/DOI/arXiv lines,
author/affiliation lines, reference-entry author lists and continuations, table-cell/numeric dumps and
model-label rows) stay verbatim-like and never count as untranslated, while normal paragraphs and
word-shaped headings stay countable. Failed blocks get one retranslation round; a block only counts
as repaired when the second audit confirms it, so `untranslated_initial/repaired/remaining` satisfy
`repaired + remaining == initial`. The remaining ids are published as `untranslated` so the UI shows
an honest marker.

## Equation repair and quality gate

Inline fragments are repaired in a dedicated low-budget pass. By default (`equationRepair: "vision"`)
every display equation is rebuilt from its page crop by the vision model in batches of ≤4 crops per
request, low reasoning, one main pass, with a single-crop degradation retry and a deterministic
extractor fallback (model LaTeX is normalised with `normalizeVisionLatex` before KaTeX/structure
validation); crops classified as prose are demoted to text and translated. If neither vision nor the
deterministic extractor yields KaTeX-valid LaTeX but the original crop exists, the renderer keeps that
crop as a last-resort `image_fallback` (quality gate `warn`, audited in
`vision-equations.json`/`qa-report.json`/job result). `all` is a backwards-compatible alias, `auto`
keeps the deterministic-only time saver, `text` is the explicit legacy text-reconstruction
experiment. All modes can be overridden per job.

A job is readable only when it is `completed`, the final alignment was written, `translated.html`
exists and is not the renderer fallback, and the quality gate is not `blocked`;
`translationReady`/`compareReady`/`readerReady` derive from that condition and a running job never
publishes a ready flag. The `qa` stage runs deterministic checks (every display equation parses with
KaTeX or is an auditable `image_fallback`, untranslated rate ≤2% with no 2+ consecutive untranslated
blocks using the shared predicate, no raw `\(`/`\[` residue, inline-math sanity, figure insertion
count, render artifacts) plus a batched vision page inspection (`qaMode: full|sample|off`, 4 rendered
pages per request, page PNGs from `python/pages_to_png.py`, 280s wall-clock budget) and writes
`qa-report.json`. The compact `publicJob.qualityGate = {status, checked, issues}` drives the UI:
`blocked` keeps the reader closed with reasons and a retry action (the translation can still be opened
with an explicit quality warning), `warn` stays readable with an issue summary. Vision ability is
probed per job: when the configured route does not accept image input, the equation stage falls back
to the legacy text-reconstruction *auto* policy with `vision_available=false` (empty
`vision-equations.json`) and QA degrades to deterministic checks with a warning — never a failed job
and never a fake `passed`.

## LaTeX rendering and PDF

The Python renderer emits a self-contained print HTML with job-local KaTeX and the original crops;
**headless Chromium** prints it to `translated.pdf` (real vector formulas, not look-alike Unicode).
Web preview, Markdown and audit metadata are produced as well. KaTeX (0.16.22) is vendored under
`assets/katex/` and each job gets a local copy so the `file://` print HTML is self-contained; re-fetch
it with `python tools/fetch_katex.py` if needed.

## Material library and document workspace

The material library is independent from the job queue: nested folders, PDF/Word upload, import of
workspace files, rename/move/remove and source streams. Every document gets a host-managed workspace
(`<docsRoot>/<docId>/{source,work,output,notes,graph,evidence}`) with a file API
(list/upload/mkdir/delete/content with Range). Listing is open, but mutations of the plugin-managed
bookkeeping trees (`notes/`, `graph/`, `evidence/`) require a one-shot user approval minted from the
file-approvals route and replayed with `X-PT-Approval`. Complete outputs are aggregated from finished
jobs, and Word/Office documents get an optional read-only preview. A single document click opens the
in-page viewer without creating a job; the explicit “open in workbench window” action opens the
standalone window exactly once. The console job queue can cancel the running job and delete a settled
job's record + folder (outputs already aggregated into the document workspace are kept); library
upload accepts PDF and Word files, while translation jobs accept PDF only.

## Continuous bilingual reader

The Host builds **ReaderModelV2** (`GET /paper-translator/api/jobs/<id>/reader`, `version: 2`) by
combining the extraction blocks (with their per-block reading style), the translations, the asset
manifest and the deterministic sentence alignment v2 (global sentence ids, 1:1/1:N/N:M/unpaired
pairs, generator `compare-v2.4`) into one reading model: front-matter blocks (title/authors/abstract,
synthesized when missing), document-ordered blocks with `kind`/`level`/`number`, `source`/`target`, a
required 11-field `style`, sentence/pair ids, and the kind-specific figure/table/equation/code/
footnote payloads. The Host only maps alignment sentences/pairs onto blocks — it never re-splits text
and never returns HTML.

The shared renderer (`assets/doc-reader.js` + `doc-reader.css`, `window.PTDocReader`) renders the model
as **two continuous paper columns** (source left, translation right) in the workbench window and in
`reader.html`: each column is an independent `overflow:auto` scroller and there is **no continuous
scroll syncing** — the columns move together only through the explicit, one-shot Auto-align feature
described below. Hovering a sentence span marks the same pair on both sides (possibly off-screen);
with Auto-align off it never scrolls. Document structure is restored from the per-block style —
heading hierarchy, font sizes, first-line/left indents, line height, paragraph spacing, list markers,
figures/tables/equations/code/footnotes/references in document order — with the same list marker on
both sides and the original figure/table crops. Reading typography uses one canonical serif stack
(Latin faces first, then the installed Regular `"Noto Serif SC"` CJK face and its fallbacks), and CJK
blocks get a 1.42×font-size line-height floor while non-CJK blocks keep the extracted line height.
Clicking a span marks the pair active on both sides without scrolling; **double-clicking** a sentence
always scrolls the opposite column once so both sides of the pair share one first-line viewport Y,
and while **Auto-align** is on a hover pair change does the same. The toggle sits next to the zoom
controls in `reader.html` and next to the comparison toggle in the workbench toolbar, persists in
`localStorage['pt.readerAutoAlign']` (default off, shared by both pages) and never changes left-click
selection or the right-click menu. Alignment renders the still-lazy opposite segment when needed
(never a full render), is a silent no-op for unpaired sentences and is one-shot: it is not re-applied
on zoom/split/resize. Sentence hover/selection and quote highlights paint a 0.95em background band
centred on the text (cloned per wrapped line, no vertical padding, no box-shadow), so they stay inside
their own line and never tint the letters of the adjacent lines; body line-height is unchanged.
Single-column mode, a draggable splitter (20–80%, double-click resets to 50%), independent zoom
(60–240% in the workbench, 80–160% in `reader.html`) and explicit “untranslated” markers are provided.
Long documents render lazily in 24-block segments per column; formulas hydrate near the viewport and a
KaTeX failure or a prose
`\mathrm{...}` renders a `[公式]` badge instead of raw LaTeX. Both surfaces accept only
`version === 2` data: a v1 payload shows a readable “outdated reader data” state, and the workbench
falls back to the `reader.html` iframe for 404/409/v1/mount failures. Both open only for a completed,
readable job — a running job shows stage/progress instead of a half-finished reader.

## Document-scoped notes

The workbench right sidebar has 文件/随笔/图/证据/技能 tabs; every note node (root or child) is backed
by its **own real DSH session** (standard agent preset with its base tools plus 9 agent-scoped
document tools — 2 graph, 3 evidence and 4 article — workspace sandbox, usage, approval fixed to
`never`, official resume; sessions are read passively through the Host `state()`/`events()` history
API, with `inspect()` only as a legacy fallback). Notes stream over NDJSON (`skill-context`,
`graph-context`, `article-context`, `edge-context`, `attachments-context`, `file-memory`, `session`,
`accepted`,
`turn-start`, `todo-write`, `request-header`, `text-delta`/`reasoning-delta`, `assistant-final`,
`tool-call`/`tool-result`, `turn-end`, `citations`, `naming`, `error`, `done`).

The conversation is rendered as **one task-briefing card per turn**: status icon + fixed “Task
briefing” label + current action/status + `elapsed · steps` + a “Steps N” toggle, a one-line approach
line (live only; the full chain-of-thought is never rendered) and, while running, the next pending
plan step. Tool calls/results, todo snapshots and error frames merge into a **default-collapsed**
process dropdown; the live card sits above the composer and moves into the chat log when the turn
ends. A **Todo dock above the composer** shows the latest plan. The composer starts at two rows and
grows with its content up to `min(40vh, 360px)`, has a 对话/代码 mode switch and, in code mode, a
multi-select workflow-skill picker persisted per note as `pt.noteSkills.<noteId>`; its request body is
`{text, mode, skills?}`.

Titles stay short and readable: an omitted/blank title is derived from the seed (root) or edge payload
(child) as the first 40 single-line characters and `titleSource` is stored
(`manual|seed|message|default|summary`); the first real user message gives a still-auto node a
provisional title, and after **every successful turn** the Host renames the node with a one-line task
summary (one bounded model call with a deterministic fallback; the `naming` NDJSON frame and
`done.naming` report `llm|fallback|unchanged`). Manual titles are never overwritten; legacy placeholder
titles are lazily migrated when the notes list/detail is read.

Sentence selections from the reader become a selection chip and five right-click actions (write note /
quick mark / ask AI / add to current note / start note with selection); edge payloads and seeds are
persisted at creation, and quick-mark does not send a message. The creation-time selection/seed is
injected honestly on **every turn** as an explicit `[edge-context]` block (UTF-8 byte budget
configurable, default `0` = the whole payload; a positive budget clips it code-point-safely with a
`…[truncated N bytes]` marker).

**Original-article access.** Every note turn also injects an `[article-context]` block built
from the newest completed translation's ReaderModelV2 (UTF-8 byte budget configurable, default `0` =
the whole block; a positive budget clips the excerpts; document title, page/block counts, this node's
source block/page/match, a source excerpt plus its translation excerpt, and a tool hint); an
untranslated document simply gets no block. The same
article is reachable on demand through four scope-local agent tools — `article_segment`,
`article_read`, `article_search` and `article_outline` — and every one answers
`{ok:false, reason:'article-not-ready'}` instead of throwing when the article is not ready.

**Multi-file input.** The note composer accepts up to 20 files per note root, uploaded to the root
session's `attachments/` directory through the note attachments routes; the next turn injects an
`[attachments-context]` block (UTF-8 byte budget configurable, default `0` = all attachment context;
a positive budget clips it). The user message text is never rewritten. Per-turn attachments are
separate from the **persistent file memory** described in the next section: attachments apply to the
current turn only, file memory survives every turn of the note.

**Reference chips.** Assistant text is tokenized into safe DOM: plain http(s)/markdown links open in a
new tab, `[ev:<id>]` opens the evidence entry, `[[block:<blockId>]]` jumps the reader to that block,
`[[file:<path>]]` opens the file preview, and `[[note:<noteId>]]` switches to that note.

A note can be tombstoned by a graph deletion: tombstoned notes are hidden from the notes list/tree by
default (`includeDeleted=1` returns them), accept no new messages (HTTP 409 `note/deleted`) and accept
no child creation (409 `note/parent-deleted`); restore clears the tombstone. A tombstoned **non-root**
note can also be removed permanently through the graph `purgeNode` operation (see the graph section):
the note file is physically deleted and the record disappears from every listing, export and
backfill, so it is never shown as a deleted node again. Note JSON writes are
serialized per logical note (atomic tmp+rename with bounded transient-`EPERM`/`EBUSY`/`EACCES` retries;
different notes stay parallel). Note sessions are only ever **archived/unarchived** through the
Host-native `workspaceController` (reversible, optional `stopActivity`, never hard-deleted, session
logs kept); the notes list and detail carry a derived `archived:boolean` which drives the graph “归”
badge. The legacy job-scoped notes UI in `reader.html` remains for compatibility.

## Persistent file memory

Every note node has a persistent **file memory** in the workbench notes panel, above the composer:
upload a file there and it stays available for every later turn of that note, unlike the per-turn
attachments that only apply to one message. The panel shows a title and a count (`n / 100`), a
multi-select upload button, a refresh action, one chip per entry (name, size, text preview, remove)
and a status line; clicking a chip opens the text preview (binaries show a “use the file tools”
hint with the path). On a Host without the feature the panel shows a readable “file-memory API not
available” state, disables its controls and never blocks sending a turn.

**Storage and boundary.** File memory is ordinary workspace data, not a second backend. Inside the
document workspace each note root folder holds its index and payloads:

```text
<doc>/notes/<rootId>/file-memory.json              { version: 1, entries: [...] }
<doc>/notes/<rootId>/file-memory/<id>-<name>       one payload per entry
```

A root without the index reads as empty and no file is created just because a note is read, so
documents from older versions are unaffected. The files live inside the plugin workspace and are
never copied outside it. Their previews and content are injected into note turns as described below,
which means the files you upload are sent to the selected model route as part of the note context —
nothing else leaves the machine for them.

**Entries and limits.** An entry carries `id` (`mem-<uuid>`), display `name`, `bytes`, `mime`,
`sha256`, `createdAt`/`updatedAt`, the ids of the notes that see it and a text `preview`. Each note
root holds at most **100 entries**; a new entry beyond that is HTTP 409 `file-memory/limit`, while
overwriting an existing name still works. Each file is capped by the existing `maxUploadBytes`
(120 MiB by default; larger uploads are 413). Uploading the same name to the same note overwrites
that entry in place (same id, `overwritten:true`) and two notes may each own an entry with the same
name. Names are sanitized (path separators replaced, leading/trailing dots and spaces removed,
≤120 characters). Text-like files (text MIME types and common document/source extensions) get a
preview built from the first 32 KiB, decoded and clipped to **5000 characters**; PDFs, images and
other binaries keep an empty preview and are never parsed. Writes are atomic (temp+rename with
bounded retries on transient Windows sharing errors) and serialized per note root.

**Per-turn context.** A note turn whose note sees at least one entry gets a `[file-memory]` block
after `[attachments-context]` and before the evidence/session blocks, with one line per visible
entry (`id | name (size, mime) → host absolute path | preview: ≤200 characters`). Its byte budget is
the existing `notes.context.attachments` setting (`0` = unlimited; a positive value caps this block)
and the NDJSON frame `{type:'file-memory', bytes, count, truncated}` reports what was injected. The
full text is never injected automatically; it is reached through the scope-local tools below.

**Scope-local tools.** Every note session registers two agent-scoped tools that only see the current
note: `file_memory_list` (no arguments; id/name/bytes/mime/createdAt, a ≤200-character preview and
the host path) and `file_memory_read {memoryId}` (text files: up to 64 KiB of text; binaries:
metadata plus the host path with a hint to read it with the file tools). Business failures are
structured results (`memory-not-found`, `missing-memory-id`, `note-not-found`), never thrown
exceptions, and a note can never read an entry it does not see.

**Child inheritance and reference counting.** Creating a child note gives the new node the parent's
**visibility** — the entries' visible note ids gain the child id, no file is copied — before the
first graph sync, so inherited entries are present immediately. Root notes start empty. Inheritance
is idempotent and skips a name the child already owns. Removing an entry (`DELETE …?memoryId=`)
detaches it from the current note only; the entry and payload are deleted when the last reference is
removed (`deleted:true`), while a child detaching leaves the parent's copy intact (`deleted:false`).

**Graph data flow.** The node workScene appends one `{name, bytes, kind:'file-memory'}` artifact per
visible entry; the `file-memory.json` index is not an artifact, and a workspace file with the same
name wins so artifact names stay unique. Upload, detach and child inheritance refresh the graph node,
so `GET …/graph`, graph queries and the graph context “products” lines list the memory names, and a
child node shows what it inherited. The existing workScene bounds still apply (the Host keeps up to
40 artifacts / 4000 name characters; the graph stores at most 20 artifacts / 32 KiB per scene and
trims with a log).

**HTTP and health.** `GET …/notes/<noteId>/file-memory` lists the entries visible to the note (with
`path`), `POST ?name=` stores the raw request body (the same mode as attachments) and
`DELETE ?memoryId=` detaches; the note detail response also carries `fileMemory`, while the note
list stays lightweight. `GET /api/health` advertises `notesApi.fileMemory:true`,
`notesApi.fileMemoryLimit:100` and a static `fileMemoryApi` descriptor (route, methods, limit,
preview length, context block, tools, artifact kind, inheritance). The workbench counts the current
note's visible entries while the server cap counts every entry of the root, so a full root can
reject an upload while the panel shows fewer than 100.

## Document graph and evidence tree

**Document graph (host-authoritative).** `lib/graph.js` keeps `<doc>/graph/graph.json` plus `.bak` and
content-addressed `snapshots/<sha256>.json`: nodes with workScene (objective/selection/artifacts/last
result) plus `snapshotSignature`/`snapshotIds`, and edges carrying base/child snapshots, the payload
intended for the child at edge creation, an additive single-line `label` (≤200 code points, default
`''`), workScene before/after, transition and a checksum. Parent/branch edges stay acyclic (reference
edges may cycle).

Deletion/removal/reparenting are **tombstones**, never physical deletes: `removeNode
{confirm:true, policy:'refuse'|'cascade'|'prune', keep?[]}` (a node with visible children is refused
with `graph/node-has-children` unless cascade/prune is explicit), `restoreNode
{includeDescendants?}`, `removeEdge`, `reparentNode`, and `updateEdge {edgeId,label}`; `addEdge` and
note creation accept `label` directly. The single exception is `purgeNode {confirm:true}`: it
permanently removes an **already tombstoned, non-root** node together with every incident edge
(structure and reference/embed alike) and deletes its backing note file through the injected
`notePurge` hook, so the audit journal keeps the history but the node can never be listed, exported,
restored or resurrected by backfill; root nodes are refused (`graph/purge-root-unsupported`).
Unified visibility hides tombstones from every read/UI path by
default (`includeDeleted=1` returns them). `GET …/graph` / `GET …/graph/export` (and GraphPatch
writes) backfill missing nodes/edges idempotently — existing nodes are authoritative and a converged
graph is not rewritten.

Every successful user/agent graph mutation first writes its **audit intent** (one JSON line per op
appended to `<doc>/graph/audit.jsonl`) and only then saves `graph.json`; an audit-write failure aborts
the whole patch with HTTP 503 `graph/audit-unavailable` (zero change), a save failure appends a
best-effort `audit/rollback` entry and rethrows, and `auditId` is returned only after the commit. The
journal rotates at 2 MiB and keeps the newest 3 segments. Snapshots are reused by content signature
and unreferenced snapshots are GC'd before every graph write (newest 8 per node, ≤600 entries
overall). Note sessions receive a `[graph-context]` parent chain (≤4 levels; the UTF-8 byte cap,
including header/separators, is configurable and defaults to `0` = unlimited) and can only submit
schema-validated **GraphPatch**
operations through the agent-scoped `graph_patch`/`graph_query` tools; an agent may modify only its own
subtree (403 `graph/forbidden`). The graph surfaces (`assets/graph-view.js` in the workbench **图** tab
and in the popped-out `assets/graph-window.html`; `assets/graph-console.js` is the popup/console shell)
are clients of the same routes, not a second state backend. The notes pane no longer hosts a
side-by-side graph panel: the tab and the popped-out window are the only graph views, and they
reconcile through the host data plus the `pt-paper-graph` BroadcastChannel.

**Process-local graph UI preferences.** `GET/PUT /paper-translator/api/graph-ui-prefs` exposes
`{skipDeleteConfirm:boolean}`. The delete dialog offers “don't ask again until restart”; when checked
and a delete succeeds, later removals of leaf nodes skip the dialog for the rest of this plugin
process. The value lives in host memory only (never a file, never `localStorage`) and resets on a
plugin reload/DSH restart. The deletion `reason` stays optional at the API level.

**Public evidence tree (document-scoped, content-addressed).** `lib/evidence.js` keeps
`<doc>/evidence/tree.json` + `.bak` + content-addressed `blobs/<sha256>` shared by every note of the
document: entries (`ev_<hash16>`) with kind quote/file/web/note/derived/image, source, tags, refs
(evidence→evidence, cycles allowed) and links (evidence↔note); the same payload is idempotent and
binary/image payloads are read back as base64. The Host injects an `[evidence-context]` list (≤8
items), resolves `[ev:<id>]` citations in assistant replies into an NDJSON `citations {known,unknown}`
event after the turn, and the workbench 证据 tab offers search, “add from selection”, JSON export and
list/detail views with clickable citations. Note agents write only through the agent-scoped
`evidence_add`/`evidence_query`/`evidence_link` tools; the tree is document-isolated.

## Runtime skill dock

The editable source of truth is the plugin's own runtime store `<stateRoot>/skills/skills.json`
(atomic writes, `.bak`, serialized writes); the bundle `skills/` folder is a read-only first-run seed
and is never written back. Skills have a scope tier: `base` skills are injected into every note turn;
`workflow` skills only when the note composer is in code mode, where each turn may select a **set**
through `skills[]` — omitted = every enabled workflow skill (auto), `[]` = no workflow skill (base
still injected), an explicit list = only those ids (deduplicated, at most 20). Injection is
deterministic (order then id) and **full-text with no character/token budget and no truncation**; the
exact injected block is reported by the `skill-context` NDJSON event (and by the preview API). The
workbench 技能 tab lists/edits/creates/deletes/enables skills, restores missing built-ins, and shows a
full-text injection preview identical to real injection. Store limits (≤200 skills, content
≤200000 characters, ≤32 references of ≤40000 characters, ≤8 MiB serialized) are disk-safety caps only.
Skills never enter the Harness global skill catalog and the translation pipeline never loads them.

## Model settings and API keys

The plugin's sidebar **Models / 模型** tab (order: library / translate / jobs / **models** / skills /
env) is the GUI for the plugin's own model configuration. The same values are also readable and
writable through the HTTP API; the file on disk is `<workspace>/.dsh-paper-translator/model-config.json`.

**Translation model** — provider (including “follow the DSH default”), model (per provider), reasoning
tier (`Default/Low/High/Max`, stored as `''/low/high/max`; `''` follows the DSH default), batch
characters (`0–1000000`, default `0` = unlimited), batch blocks (`0–1000`, default `0` = unlimited),
concurrency (`1–32`, default `8`; a parallelism setting, not a budget), and collapsible per-stage
reasoning overrides for `glossary`, `translate`, `equation` and `qa` (the same four tiers; empty =
follow the baseline).

**Note-assistant model** — provider/model/reasoning tier (empty = follow the DSH default model
selection), four context budgets in UTF-8 bytes (`graph`/`edge`/`article`/`attachments`, all default
`0` = inject the whole block; a positive value `1–1000000` caps that block), and the turn timeout
(`0–1440` minutes, default `0` = no timeout, only a manual stop ends the turn). Selecting a note model
also updates the DSH default model selection (platform behaviour, shown as a hint in the panel).

**Zero means unlimited.** Every budget accepts `0` and treats it as “no cap” (not “off”); a positive
value is an explicit upper bound. The panel shows one **Unlimited** checkbox per budget (checked =
`0`) and a **Generous preset** button that fills bounded values in one click: batch chars `60000` /
blocks `100` / concurrency `8`; context `200000` / `200000` / `200000` / `100000` bytes; turn timeout
`120` minutes. `concurrency` is the only tunable without an unlimited mode. Reasoning tiers are fixed
to `Default/Low/High/Max` — `off` is no longer offered (a legacy file storing `off` or `default` is
normalized to the empty Default tier, with a warning for `off`) — and **multi-agent collaboration is
not implemented**: the panel exposes no agent-team controls and the translation/note pipelines run on
the configured single route. `GET /api/models` publishes the same bounds as `limits` plus
`reasoningEfforts` and `presets`; health/report JSON always prints `0` for an unlimited budget and
never `Infinity`/`NaN`.

**API keys** — provider dropdown with a status badge (configured / not configured / source / not
writable / no key needed), a `password` input, save and clear actions. Keys are written with the Host
credential service and are never logged, returned or echoed; `deepseek-account` needs no key. When a
provider declares no credential reference, saving answers `400 models/no-api-key-ref` and the key must
be configured in the DSH Models settings instead.

**Storage and effect.** Settings are normalized and validated server-side, written atomically, and
take effect without a plugin reload: batching/concurrency apply to the next translation, context
budgets and turn timeout apply to the next note turn. Missing fields get the documented defaults
(`0`/`0`/`8`, context all `0`, timeout `0`); out-of-range values are rejected field by field and fall
back to the default. A file that still holds exactly the old default budgets (6000/8/5,
5000/4000/2200/1200 and 10 minutes) with no explicit model route is upgraded to the new unlimited
defaults when it loads; any tuned value is preserved, and a `0` stored by the previous release as
“do not inject” now means “inject without a cap”. Empty provider/model/effort values keep following
the DSH default route.

**Validation.** A non-empty provider must exist in the live model catalog and its model must belong to
that provider; a `reasoningEffort` from the fixed four tiers is accepted regardless of what the model
advertises (the catalog's own efforts are shown only as a hint), and a `model` without a `provider`
(or an effort without a model) is rejected. When the catalog is unavailable, saving a setting that
keeps a non-empty provider/model is rejected until the catalog recovers (a few seconds later); a plain
numeric-only change is accepted when no model route is stored. Hand-editing the file with unknown ids
still loads (pure normalization does not query the catalog), but the next save validates them.

**Limits of this release.** There is no connectivity test (`POST /models/test` is not implemented): a
configured route is exercised by the first real translation or note turn, and an unusable route
surfaces through the normal job/note error path. The panel is part of this plugin release; on a Host
still running an older plugin build (`404`/`405`/`501` from the models API) it shows a readable “not
enabled” state and leaves the other tabs untouched.

## Architecture

```
Console (client.js)                          Host (index.js)
───────────────────                          ────────────────
sidebar.panellist ──opens──▶ main slot       tool: paper_translate
  app shell: topbar / in-page paper viewer   HTTP API + cookie/token auth
  bookmark sidebar: library / translate      serial job queue + batch records
  options / jobs+queue / models / skills /   material library (lib/library.js)
  env                                        document workspace (lib/workspace.js)
        │                                    reader model v2 (lib/document.js)
        │                                    alignment v2 + compat compare v3 (lib/compare.js)
        │                                    note store (lib/notes-store.js)
        │                                    note sessions (lib/note-sessions.js)
        │                                    note graph (lib/graph.js)
        │                                    article index + tools (lib/article.js, lib/note-article-tools.js)
        │                                    post-turn naming (lib/note-naming.js)
        │                                    evidence tree (lib/evidence.js)
        │                                    runtime skills (lib/skill-store.js + lib/skills.js)
        │                                    model settings (lib/model-settings.js)
        │                                    health defaults / duplicate-job guard
        │                                    viewer-state cache (lib/viewer-state.js)
        │                                    active view: process-local current-paper pointer (memory only)
        │  BroadcastChannel('paper-translator') invalidation {kind,at} (console ⇄ workbench)
        ▼                                             │
  Workbench window (system browser / popup)           │
  flex column: bar 46 / notice / main / status 24     │
  topbar: compare / zoom / sidebar                    │
  dual-pane structured reader (doc-reader.js) / files │
  right sidebar: 文件 | 随笔(chat+graph) | 图 | 证据 | 技能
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
          note context → [article-context] + 4 scope-local article_* tools
          note attachments → <doc>/notes/<rootId>/attachments/ + [attachments-context]
          note file memory → <doc>/notes/<rootId>/file-memory.json + file-memory/ + [file-memory]
          post-turn naming → one-line node title (titleSource summary) + empty parent-edge label
          notes graph UI → assets/graph-view.js in the 图 tab; assets/graph-window.html popup
          skill injection → runtime skill store; base every turn / workflow in code mode (full text)
          active view → console writes GET/PUT /api/active-view; workbench follows read-only
          document graph → <doc>/graph/graph.json + snapshots; note agents submit GraphPatches only
          evidence tree → <doc>/evidence/tree.json + blobs; note agents submit evidence tools only
```

- The client bundle is a plain JS module-loader factory: no build step, no duplicate React. It renders
  the console app shell (topbar, in-page paper viewer, collapsible bookmark sidebar) and owns the
  window-opening helpers. `isDesktopShell()` detects the DSH Electron shell (`Electron/` UA or
  `window.dshDesktop`); `openStandalone()` makes **exactly one** `window.open` on Desktop and treats
  the shell's null return as success, while web profiles make one named popup attempt and fall back
  in-page only when it is blocked. The console is the only writer of the process-local active view.
- The Host bundle uses only Node built-ins plus Cordis services (`tools`, `web`, `llm`, `subprocess`,
  `webServer`, optional `connection`, `credentials`), so it installs as an ordinary profile bundle.
- The workbench window is a Host-served static page and keeps no truth of its own: documents, jobs,
  reader data and workspace files come from `/api/*`, while window geometry, compare/zoom and sidebar
  width go to the Host **viewer-state cache** (a UI preference store). Which paper it shows is the
  process-local **active view** (`GET /api/active-view`, memory only, `persistent:false`): the
  workbench fetches it on boot, polls it while visible, re-checks on `view` hints and focus, and never
  writes it.
- Cross-window consistency is invalidation-only: both windows post `{kind,at}` on
  `BroadcastChannel('paper-translator')` after mutations and re-read the Host snapshot;
  `storage`/`focus`/`visibilitychange` are fallbacks and 1.5s/8s polling is the last resort.
- `POST /api/jobs` is idempotent per document: while a queued/running job exists for the same docId or
  resolved sourcePath the Host returns HTTP 409 with `existingJobId`; settled jobs allow re-create and
  batch resume is unaffected.
- The material library shares the plugin state directory but is an **independent viewer backend**: it
  never creates or mutates jobs; the document↔job association is a read-only join. Only finished
  deliverables are aggregated into `output/`; per-block job artifacts stay in the job directory.
- The reading model is generated by the Host: `lib/compare.js` produces the deterministic alignment v2
  and `lib/document.js` combines extraction (per-block style), translations, the asset manifest and
  alignment v2 into **ReaderModelV2**. The Host returns plain text/asset URLs/LaTeX only, never HTML,
  and never re-splits sentences; legacy jobs without per-block styles get deterministic fallbacks and
  their alignment is lazily built/persisted on the first `/reader` request. The old `compare-model` v3
  endpoint is kept for compatibility but is no longer used by the UI.
- Margin notes are document-scoped: `lib/notes-store.js` stores roots/nodes/edge/seed under
  `<doc>/notes/<rootId>/`, and `lib/note-sessions.js` backs every node with its own real DSH session
  (cwd = the root folder, approval pinned to `never`, official resume). The Host streams normalized
  NDJSON events and derives transcripts from the authoritative session log through the Host
  `state()`/`events()` API.
- Note file memory is Host-authoritative as well: `lib/file-memory.js` keeps one index plus payloads
  per note root, serializes writes per root and backs the workbench panel, the `[file-memory]`
  context block, the two scope-local tools and the `kind:'file-memory'` workScene artifacts.
  Inheritance only adds note ids to existing entries and never copies files.
- The runtime skill store is Host-authoritative (`lib/skill-store.js`); the bundle `skills/` files are
  a read-only first-run seed. The public evidence tree is Host-authoritative (`lib/evidence.js`).
- The document graph is Host-authoritative (`lib/graph.js`): tombstones, audit-before-save, idempotent
  backfill, content-addressed snapshots and GC, and agent-scoped GraphPatches (an agent may only write
  its own subtree; structure edges need both endpoints inside it, `reference` may cross).
- KaTeX (0.16.22) is vendored under `assets/katex/`; each job gets a local copy so the `file://` print
  HTML is self-contained.

## HTTP API surface

All routes are under `/paper-translator/api/`. Since 1.14.3 the route declares a DSH 0.4
`WebRoute.auth` policy: Harness pages (Web and the Desktop `dsh-app://` shell) are authenticated by the
Peer the DSH carrier admits, so no page token or loopback heuristic is needed and the fix survives DSH
upgrades. The standalone system-browser workbench is opened per click through
`POST /api/workbench/launch` (Peer, token header or an older carrier's `connection.admit` only; never
the workbench cookie or a query token), which returns a URL with a one-time, 60 s
`launch` nonce; serving `workbench.html` redeems it for an HttpOnly, `SameSite=Strict` session cookie
(12 h, revoked on plugin reload). `/api/health` never carries a token. `?token=` is a separate,
read-only file-link secret accepted only on `GET/HEAD /api/file` and
`/api/library/documents/<id>/file`. The API token rotates on every plugin reload (an open workbench
then asks to be reopened from the Harness plugin). Cross-site requests get 403 and missing auth 401.
The `[ev:]`/`[[…]]` markers and injected context blocks are described in
[Reference and context markers](#reference-and-context-markers).

| Area | Endpoints |
|---|---|
| health | `GET /api/health` — `version` (plugin version, currently `1.14.3`), `codegen` (host reload probe, currently `v1.25.0-toc-purge-ui-sync`), `origin`, `workbenchLaunch` (`apiVersion:1`, `nonceTtlMs`, `sessionTtlMs`; no token), `viewerState`, `activeView`, `workspaceApi`, `docsRoot`, `notesApi` (`version:2`, `docScoped`, `sessions`, `approval:'never'`, `agentPreset:'standard'`, `attachmentLimit:20`, `fileMemory`, `fileMemoryLimit:100`, `model`, `modelConfigurable`, `contextBudgets`, `turnTimeoutMinutes`), `modelsApi` (`version:1`, `configurable`, `configFile`, `translation`, `notes` — unlimited budgets print `0` —, `catalog:{available,providers,models}`, `apiKeys:{supported,providers}`, `noteModel:{configured,applied}`), `fileMemoryApi` (route/methods/limit/preview/context/tools/artifact kind/inheritance), `articleApi`, `graphApi`, `evidenceApi`, `fileGateway`, `sessionApi`, `notesSkills`, `defaults`, `equationRepairModes`, `qualityGate`, `glossaryApi`, `visionPipeline`, `stageReasoning`, `toolTimeoutMs` |
| model settings | `GET /api/models` → `{ok,version:1,settings,effective,catalog,providers,limits,reasoningEfforts,presets}`; `PUT /api/models` body `{translation?,notes?}` → same report + `changed` (400 with `errors[]`); `POST /api/models/reset`; `POST /api/models/api-key` body `{provider,apiKey}`; `DELETE /api/models/api-key?provider=` — see [Model settings and API keys](#model-settings-and-api-keys) |
| skills (runtime store) | `GET/POST /api/skills`; `GET/PATCH/DELETE /api/skills/<id>`; `POST /api/skills/preview` (`{mode, skill?, skills?}`, same context builder as real injection; full text, `budget.maxChars:0` = unlimited); `POST /api/skills/restore` |
| inputs | `GET /api/pdfs`; `POST /api/upload?name=` |
| jobs | `GET/POST /api/jobs`; `GET /api/jobs/<id>`; `POST /api/jobs/<id>/cancel`; `DELETE /api/jobs/<id>` (settled only; queued/running → 409 must cancel first; removes record + job dir, keeps document-workspace outputs). `POST /api/jobs` accepts a workspace-relative `path` **or** a library `docId` (docId wins), plus `targetLang`, `maxTerms` (0 = model decides), `translateReferences`, and per-job `equationRepair`/`qaMode`/`reasoningEffort`/`inlineReasoningEffort` overrides; duplicate document/source → 409 `existingJobId` |
| reader data | `GET /api/jobs/<id>/reader` (**ReaderModelV2**, `version:2`; lazily builds/persists alignment v2 for legacy jobs; 404 unknown job, 409 no extraction/translations; plain data, no HTML); `GET /api/jobs/<id>/alignment` |
| comparison (legacy) | `GET /api/jobs/<id>/compare-model` (v3 / `rowLevel:"sentence"`, kept for compatibility); `GET /api/jobs/<id>/alignment-v2` (v2, generator `compare-v2.4`) |
| document notes (real sessions) | `GET/POST /api/library/documents/<docId>/notes` (`includeDeleted=0\|1`); `GET …/notes/<noteId>` (list + detail; the detail also carries `attachments`, `fileMemory` and the additive `edgeInjection` metadata; every record carries a derived `archived:boolean`); `POST …/notes/<noteId>/messages` (body `{text, mode?:'chat'\|'code', skills?: string[], skill?}`; NDJSON; concurrent turn → 409 JSON; bad mode/skill → 400; tombstoned note → 409 `note/deleted`; the configured turn timeout (Models tab, `0` = no timeout) emits an `error` frame then cancels); `POST …/notes/<noteId>/stop`; `GET/POST/DELETE …/notes/<noteId>/attachments` (`POST ?name=<urlencoded>` raw bytes ≤ `maxUploadBytes`, ≤20 per note root → 409 `note/attachment-limit`); `GET/POST/DELETE …/notes/<noteId>/file-memory` (`GET` visible entries with `path`; `POST ?name=<urlencoded>` raw bytes ≤ `maxUploadBytes`, ≤100 entries per note root → 409 `file-memory/limit`, same name overwrites in place; `DELETE ?memoryId=` detaches, a payload is deleted with its last reference; every successful mutation refreshes the graph node); `GET …/notes/<noteId>/session` (`archived:true\|false\|null`); archive/unarchive through the Host-native workspace controller |
| document article (read-only) | `GET /api/library/documents/<docId>/article` (outline + `apiVersion:1`; untranslated → `article:null` + `reason:'article-not-ready'`); `GET …/article/outline`; `GET …/article/segment?noteId=` (this node's seed-resolved slice + the exact injected `[article-context]`; `noteId` required → 400). Read-only, never returns whole block bodies |
| document graph (host-authoritative) | `GET …/graph` (idempotent backfill + summary); `GET …/graph/nodes/<noteId>?includeDeleted=0\|1` (tombstones 404 by default; `context` is the parent chain, byte-capped only when a positive graph budget is set); `GET …/graph/edges/<edgeId>` (removed/dangling 404 by default; includes `label`); `GET …/graph/audit?limit=&before=&nodeId=`; `POST …/graph/auto-label` (`{edgeId}` → one bounded model call, failure keeps the label empty); `POST …/graph/patches` and `POST …/graph` (schema-validated GraphPatch: `setWorkScene` / `updateNode` / `takeSnapshot` / `addEdge` / `addReference` / `updateEdge` / `removeNode` / `restoreNode` / `removeEdge` / `reparentNode` / `purgeNode`; tombstone semantics except the permanent `purgeNode` for an already-tombstoned non-root node, audit-before-save, `auditId`/`auditIds` in the response) |
| document evidence tree (host-authoritative) | `GET/POST …/evidence` (summary / add text·path·base64; content-addressed and idempotent); `GET …/evidence/<evidenceId>` (entry + blob utf8/base64); `GET …/evidence/query?id=&query=&tags=&kind=&noteId=`; `POST …/evidence/links`; `GET …/evidence/export` |
| legacy job notes | `GET/POST /api/jobs/<id>/notes`; `GET/PATCH/DELETE /api/jobs/<id>/notes/<noteId>`; `POST /api/jobs/<id>/notes/<noteId>/chat` (NDJSON; `reader.html` fallback only) |
| batches | `GET/POST /api/batches`; `GET /api/batches/<id>`; `POST /api/batches/<id>/cancel`; `POST /api/batches/<id>/resume` |
| material library | `GET /api/library`; `POST /api/library/folders`; `PATCH/DELETE /api/library/folders/<id>`; `POST /api/library/documents?name=&folderId=` (pdf/docx); `POST /api/library/import`; `GET/PATCH/DELETE /api/library/documents/<id>` (DELETE `?workspace=1` for two-level delete); `GET/HEAD …/file`; `GET/HEAD …/preview` |
| document workspace files | `GET/POST/DELETE …/files`; `POST …/files/mkdir`; `GET/HEAD …/files/content` (Range/HEAD/download); `GET/HEAD …/files/preview` (Office→PDF). Mutating `notes/`/`graph/`/`evidence/` requires a one-shot approval: `POST …/file-approvals` (`{op,path,recursive?,bytes?}`) → approve/deny with `POST …/file-approvals/<approvalId>/approve\|deny` → replay with `X-PT-Approval` (or `?approval=`); unapproved → 409 `approval-required` with no side effect (approve→consume 60s, pending TTL 5min, ≤20 pending/doc) |
| settings | `GET/PUT /api/settings` (`docsRoot` for new document workspaces) |
| workbench / viewer state | `GET/PUT /api/viewer-state` (per-document window geometry + reader toggles; UI preference cache) |
| active view (process-local) | `GET /api/active-view` → `{ok,apiVersion:1,persistent:false,rev,view:{docId,jobId,at}\|null,updatedAt}`; `PUT /api/active-view` body ≤4 KiB `{docId?,jobId?}` (null/empty clears, `rev` increments, no broadcast). Memory only; the console is the only writer |
| environment | `GET /api/env` (self-check report); `POST /api/env/settings`; `POST /api/env/install`, `GET /api/env/install`, `POST /api/env/install/cancel` |
| files / assets | `GET /api/file?job=&name=`; `/paper-translator/assets/*` (`workbench.html`, `reader.html`, `graph-window.html`, `doc-reader.js`/`.css`, `compare.js`/`.css`, `graph-view.js`/`.css`, `graph-console.js`, `graph-window.js`, `notes-refs.js`, `skill-picker.js`/`.css`, vendored `assets/katex/`); HTML entries are `no-store`, other assets cache for 24h — bump the HTML `?v=` query when changing any asset |
| experimental / diagnostic | `POST /api/vision-probe` (read-only diagnostic probe; the normal pipeline runs its own vision rebuild and page-QA stages and never depends on this route) |

The agent-facing `paper_translate` tool exposes the same job options (`path`, `target_lang`,
`max_terms`, `translate_references`, `equation_repair`, `qa_mode`, `reasoning_effort`).

## Configuration

The bundle patch inserts one row; edit `config` in a profile patch to tune it:

```yaml
- insert:
    - id: paper-translator
      name: '@page996/dsh-paper-translator'
      config:
        targetLang: zh-CN        # default target language
        maxTerms: 0              # 0 = the model decides the key-term count (4-64 = soft cap)
        equationRepair: vision   # vision = page-crop rebuild + deterministic fallback (default)
                                 # all = alias; auto = deterministic-only saver; text = legacy experiment
        qaMode: full             # quality-gate vision inspection: full | sample | off
        reasoningEffort: ''      # '' = adapter default; bundle/job-level override: off|low|high|max
        inlineReasoningEffort: low  # inline-math repair stage budget
        translateReferences: false  # translate the reference list too
        provider: ''             # empty = use the default model selection
        model: ''
        # workspaceDir/pythonPath/chromePath: '' = auto-detected (see docs/ENVIRONMENT.md)
        workspaceDir: ''
        pythonPath: ''
        chromePath: ''
        pythonEnvDir: ''         # '' = <workspaceDir>/.dsh-paper-translator/python-env
        pipMirror: ''            # alternate PyPI index, e.g. https://pypi.tuna.tsinghua.edu.cn/simple
        jobsDir: .dsh-paper-translator
```

`workspaceDir` is where PDFs, job outputs and the material library live. It is optional: when empty
the plugin uses the session's working directory, and a profile that keeps its data elsewhere pins this
one value in its own `cordis.patch.yml` (the bundle itself ships no machine paths). Whatever it
resolves to is the **only** source root: `POST /api/jobs` resolves `path` (absolute or relative)
against the workspace and rejects anything outside it, so the source PDF is always a workspace file.
`workspaceDir` being empty changes where the workspace is detected, not what may be read.

The environment keys are all optional and empty by default — the Host discovers them per machine
(see [ENVIRONMENT.md](ENVIRONMENT.md)):

- `pythonPath`: a Python 3 interpreter to use. Empty = discovered from `py`/`python`/`python3`, `PATH`
  and the platform's install locations, then the plugin's own environment.
- `chromePath`: Chrome/Edge/Chromium for the headless PDF print. Empty = discovered from common
  locations and `PATH` names; without any browser only HTML + Markdown are emitted.
- `pythonEnvDir`: where the plugin's private virtual environment lives. Empty =
  `<workspaceDir>/.dsh-paper-translator/python-env`. The **Environment** tab can create it and install
  only the missing packages.
- `pipMirror`: an alternate PyPI index.

Other defaults: `maxUploadBytes` 120 MiB (upload/import input cap, also used by the material library
and document workspace uploads), `toolTimeoutMs` 60 min (tool deadline, configurable 1 min–6 h),
`keepJobs` 40 (history jobs loaded at startup).

`equationRepair`: `vision` (default) rebuilds every display equation from its page crop with the
vision model; `all` is a backwards-compatible alias of the same path; `auto` skips the model only when
the deterministic extractor LaTeX is KaTeX-valid, structurally clean and was extracted with
confidence >= 0.9; `text` is the explicit experimental legacy text-reconstruction path. All modes can
be overridden per job; the config default stays `vision`.

`qaMode`: `full` (default) inspects every rendered page with the vision model (4 pages/request, page
PNGs produced by `python/pages_to_png.py`), `sample` inspects the first/middle/last pages plus
deterministic failures, `off` keeps only the deterministic checks. It can be overridden per job.

`maxTerms`: `0` (default) means the model decides how many key terms the paper needs; a positive value
between 4 and 64 is kept as a soft cap for compatibility. Every term costs exactly one `web.search`
query.

`reasoningEffort` controls the reasoning budget of plugin LLM calls (glossary, translation, display
equation repair); `''` keeps the adapter default. This is a bundle/job-level value, separate from the
Models tab: the tab offers the fixed Default/Low/High/Max tiers, while a direct bundle/job override
may still pass the catalog's explicit `off`. `inlineReasoningEffort` (default `low`) is a
stage-specific budget for the many short inline-repair requests; display reconstruction keeps the
job-level effort. Effective stage budgets are exposed by `GET /api/health` as `stageReasoning`.

**Runtime settings versus bundle config.** The document workspace root (`docsRoot`, default
`<stateDir>/library/docs`) and the model configuration are runtime settings, not bundle config:
`GET/PUT /api/settings` stores `docsRoot` in `<stateDir>/settings.json`, and the Models tab stores
`<stateDir>/model-config.json`. A `docsRoot` change only affects documents uploaded/imported
afterwards — existing documents keep their recorded workspace, and previous roots stay in
`docsRootHistory`. The path must stay inside the workspace and must not overlap
`jobs`/`uploads`/`library/files` (in either direction).

Word/Office preview uses the Harness `officeToPdf` service when the surrounding composition provides
it. When it is absent the preview routes answer `503` and the window falls back to download/external
open; Word documents are always read-only previews (edit them externally and refresh).

## Data directory layout

- **Job files**: `<workspace>/.dsh-paper-translator/jobs/<job-id>/` — `job.json` (public snapshot),
  `extraction.json` (with per-block reading styles and `source.bodySize`/`bodyLeading`), `assets/`
  (locked crops + manifest), `translations.json`, `alignment.json`, `alignment-v2.json`,
  `vision-equations.json`, `qa-report.json`, `page-images/`, `translated.html`,
  `translated.print.html`, `translated.md`, `translated.pdf`, `render-meta.json` and `notes.json`.
  Batches persist under `<jobsDir>/batches/`.
- **Material library**: `<workspace>/.dsh-paper-translator/library/` (`library.json` + `files/`
  uploads).
- **Document workspaces**: `<docsRoot>/<docId>/` (default docsRoot
  `<workspace>/.dsh-paper-translator/library/docs`): `source/`, `work/`, `output/` (complete outputs
  aggregated from finished jobs), `notes/<rootId>/` (`root.json` + `nodes/*.json` + `attachments/`,
  plus `file-memory.json` and `file-memory/<id>-<name>` for the persistent file memory), `graph/`
  (`graph.json` + `.bak` + `snapshots/<sha256>.json` + `audit.jsonl`), `evidence/`
  (`tree.json` + `.bak` + content-addressed `blobs/<sha256>`).
- **Note sessions**: each note node's conversation lives in the Host session log (`~/.dsh/sessions/…`,
  the authoritative transcript, read through the Host `state()`/`events()` history API); note JSON only
  stores metadata/edge/seed plus `title`/`titleSource` and the optional tombstone fields.
- **Runtime skill store**: `<workspace>/.dsh-paper-translator/skills/skills.json` (+ `.bak`); the bundle
  `skills/` folder is a read-only first-run seed.
- **Office preview cache**: `<stateRoot>/library/previews/` (library sources) and
  `<doc>/output/preview/` (workspace files).
- **Viewer preferences**: `<workspace>/.dsh-paper-translator/viewer-state.json` (workbench window
  geometry and reader toggles; a UI cache, not document/job truth). The current paper is **not** stored
  here: it lives in the Host's process-local in-memory active view (`GET/PUT /api/active-view`, not
  persisted, cleared by a plugin reload/process exit).
- **Browser-local UI preferences**: `pt.translateOpts` (shared translation options),
  `pt.sidebar.open/tab/width` (console sidebar), `pt.splitRatio` (console paper-viewer split),
  `pt.compareSplit` (workbench reader splitter), `pt.readerSplit` (`reader.html` splitter),
  `pt.wbSidebarCollapsed` (workbench sidebar), `pt.notesGraphWidth`/`pt.notesGraphCollapsed` (notes
  graph panel), `pt.notesGraphConsole` (graph view fit/zoom), `pt.focusMode`, `pt.compareOn`,
  `pt.noteMode.<id>`, `pt.noteSkills.<id>`, `paper-translator-ui-lang`; none of them carries business
  state.

## Job outputs and observability

Every job records:

- `result.verification` — automatic read-only contract checks over the job artifacts and the final PDF
  (`extraction` / `job` / `render`); failures are warnings, never a status change.
- `result.timings` — `extract / glossary / translate / equationRepair / render / chromium / qa /
  verification / overhead / total` in milliseconds.
- `result.usage` — per-stage token accounting and `emptyOutputRetries` (the main retry-waste signal).
- `result.quality` / `result.qualityGate` — full and compact quality-gate reports, plus `htmlReady`,
  `qaMode`, `equationMode` and `untranslatedIds`; `result.formulaRepair.image_fallback` counts
  last-resort crop images.

Readiness is completion-only: `publicJob.translationReady` / `compareReady` / `readerReady` are true
only when the job is `completed`, the final alignment was written, `translated.html` exists and is not
a render fallback, and the quality gate is not `blocked`; a running job never advertises a ready flag.
`publicJob.phase` ranges over `queued|extract|glossary|translate|inline|equation|render|qa|done|failed`.
Batches are named groups of serial jobs with aggregated progress, verification verdicts and usage;
records persist under `<jobsDir>/batches/` and can be cancelled or resumed after a restart.

When a job is tied to a library document (`docId`), the Host aggregates its **complete deliverables**
into that document's workspace before the job is marked completed: `translated.pdf/html/md` are copied
to `<doc>/output/` (identical content is skipped by sha256), an `output/job-<jobId>.json` record is
written, and the summary lands in `job.result.outputAggregation`. Per-block artifacts stay in the job
directory; aggregation failures are logged and never change the job status.

Margin notes are document-scoped and separate from job artifacts: each note root/child is a JSON
metadata record under `<doc>/notes/<rootId>/`, while its conversation is a real DSH session. The
document graph lives in `<doc>/graph/` and the public evidence tree in `<doc>/evidence/`; both are
host-authoritative (note agents submit GraphPatches / evidence tools only). After a successful note
turn the Host may update the node title (`titleSource:'summary'`) and fill an empty parent-edge label —
both reported through the NDJSON `naming` frame and `done.naming`. The legacy per-job `notes.json` on
job-scoped notes routes is kept only for the `reader.html` fallback UI.

## Contracts and boundaries

- **Single source of truth** — the Host owns jobs, files, reader data, notes, chat, the material
  library, the document graph and the public evidence tree. Client/reader only talk to
  `/paper-translator/api/` and static assets; they never read job files or keep a second state store.
- **Standalone workbench window** — `workbench.html` is a public same-origin static page with no token
  in the URL; it reads data only through `/paper-translator/api/`. Window geometry and reader toggles
  live in the host viewer-state cache (a UI preference store, never a second source of truth). Which
  paper the window shows comes from the process-local active view; URL `doc`/`job` params only serve an
  older Host without the API.
- **Active view is process-local** — `activeView = {docId,jobId,at,updatedAt,rev}` lives in plugin
  memory only (never on disk, never in localStorage). The console is the only writer and the workbench
  is a read-only follower; a plugin reload or process exit resets it to `view:null`.
- **Authentication** — cookie → per-process token → same-origin loopback fallback; cross-site 403,
  anonymous 401.
- **Text layer is the extraction path; scoped vision is allowed** — OCR, screen capture and
  mouse/keyboard automation are not used; headless Chromium only prints PDFs (and renders QA page
  images). Vision (when the configured route accepts image input) is used for display-equation rebuild
  and batched per-page QA; every vision result is cross-checked with KaTeX/deterministic validation and
  falls back to the validated extractor LaTeX when unavailable. The read-only `vision-probe` route
  stays a diagnostic entry and never rewrites job artifacts.
- **No table rebuild, no Unicode look-alikes** — original crops by index; real LaTeX/KaTeX formulas. A
  display equation whose vision rebuild and deterministic LaTeX both fail may keep its original page
  crop as an auditable last-resort `image_fallback` (quality gate `warn`); this never replaces the
  normal formula path and never bypasses the gate.
- **Data locality** — papers, notes and job outputs stay in workspace directories. External network is
  limited to user-requested paper downloads and the plugin's terminology web search.
- **Material-library / workspace safety** — registered paths are workspace-relative and re-checked
  with `ensureInside`; the source route serves only recorded documents; default removal keeps the
  workspace and never deletes the workspace original, while `?workspace=1` deletes only the
  Host-managed document folder.
- **Document workspace file API** — every path is workspace-relative POSIX inside the document folder,
  re-validated with `ensureInside` **and** realpath checks (including intermediate components);
  symlinks/junctions, reserved internal paths and arbitrary filesystem paths are rejected, and
  recursive deletes never follow links. Listing/reading the plugin-managed `notes/`/`graph/`/`evidence/`
  trees stays open, but writing/deleting/mkdir inside them requires a one-shot file approval (mint →
  user approve/deny → replay with `X-PT-Approval`; pending TTL 5 min, approve→consume 60 s, ≤20 per
  document, in-memory only); an unapproved call is 409 `approval-required` with no side effect.
  Approval decisions and the executed file mutations are appended to the document audit journal.
  `docsRoot` must stay inside the workspace and must not overlap the plugin-managed
  `jobs`/`uploads`/`library/files` directories.
- **Real note sessions** — each note node maps to its own DSH session created/resumed through public
  session APIs only (no monkey-patching or wrapping Host services); approval is pinned to `never`
  (fail-closed) and cwd is the note root folder under the workspace sandbox. The Host only subscribes
  itself to its own sessions, streams normalized NDJSON (`todo-write` included), filters Host-injected
  context out of visible user bubbles, and keeps the session log as the transcript source of truth.
  Titles are deterministic (`titleSource` `manual|seed|message|default|summary`); manual titles are
  never overwritten, and a GraphPatch rename updates the note JSON title as well (`manual`). A graph
  deletion tombstones the note JSON; note sessions are only archive/unarchived through the
  Host-native `workspaceController` (reversible, never hard-deleted, session logs kept) and those
  operations are audited. Legacy job-scoped notes remain available for the fallback reader.
- **Original-article access is budgeted and scope-local** — a note turn gets an
  `[article-context]` block (unlimited by default, capped when a positive budget is set) built from
  the newest completed translation's ReaderModelV2, and the article itself only through the four
  agent-scoped `article_*` tools of its own note; a document
  without a completed translation yields no block and `{ok:false, reason:'article-not-ready'}` tools
  (never an exception, never fabricated text). The HTTP article routes are read-only and return
  outline/slice metadata plus the exact injected slice, never whole block bodies.
- **Attachments stay inside the note root** — uploaded files are written to the note root's
  `attachments/` directory (name sanitized and capped, ≤20 files per root, ≤ `maxUploadBytes` each),
  surfaced by the notes `attachments` routes and injected as an `[attachments-context]` block
  (unlimited by default, capped when a positive budget is set);
  the user message text is never rewritten. They are ordinary workspace files readable by the note
  agent's own file tools, not a second storage backend.
- **File memory stays inside the note root and the workspace** — uploaded memory payloads are written
  under `<doc>/notes/<rootId>/file-memory/` with an atomic index at `<rootId>/file-memory.json`
  (name sanitized and capped, ≤100 entries per root, ≤ `maxUploadBytes` each, ≤5000-character text
  preview, never parsed for binaries), surfaced by the `file-memory` routes and injected as a
  `[file-memory]` block whose budget is the existing note-attachments budget (0 = unlimited). Child
  notes inherit visibility, not copies; removing an entry detaches it from one note and only the last
  reference deletes the payload. The files are workspace data, and the injected preview/content is
  sent to the configured model route as part of the note turn.
- **Workspace is the only source root** — `resolveSourcePath` accepts an absolute or relative path
  only when it resolves inside the configured workspace (`workspaceDir`, otherwise the Host working
  directory), requires a `.pdf` file within `maxUploadBytes`, and rejects everything else. There is
  no session-working-directory fallback on any platform; the macOS line carries the same rule.
- **Document graph is host-authoritative** — only the Host writes `<doc>/graph/`; note agents submit
  schema-validated GraphPatches through the agent-scoped `graph_patch`/`graph_query` tools or the HTTP
  patch route, and both share one validation/apply path. An agent may only mutate its own subtree (403
  `graph/forbidden`); HTTP patches are document-scoped user paths. Edges carry the delta actually
  exchanged with the child plus base/child snapshots, workScene before/after, transition and checksum,
  and the additive single-line relation `label`. Deletion/removal/reparenting are tombstones (never
  physical deletion). Every user/agent mutation appends to the append-only `<doc>/graph/audit.jsonl`
  (2 MiB rotation, newest 3 segments kept); the read-driven backfill only creates missing nodes/edges.
  Corrupt/unknown `graph.json` restores from `.bak` with a warning or quarantines itself as
  `graph.corrupt-<ts>.json` — it is never silently discarded.
- **Evidence tree is host-authoritative** — only the Host writes `<doc>/evidence/`; note agents submit
  content-addressed entries through the agent-scoped `evidence_add`/`evidence_query`/`evidence_link`
  tools or the HTTP routes, and both share one validation path. Entries are idempotent by content hash,
  binary/image payloads are read back as base64, and the tree is isolated per document. Citations only
  check reference existence (known/unknown) and never force the model to cite.
- **Skills are plugin-internal and host-authoritative** — the runtime store is the only editable source
  of truth; the bundle `skills/` folder is a read-only first-run seed. Skills are injected only into
  the plugin's own note sessions through the plugin's own `note-sessions` context provider (no Host
  service wrapping/proxying, no global builtin), never into the Harness global skill catalog, and never
  into the translation pipeline.
- **Reading typography is a client readability correction** — the reader/workbench/translated/print
  outputs share one canonical serif stack (Latin faces then the installed Regular `"Noto Serif SC"`
  CJK face and fallbacks; no network fonts are loaded). Blocks whose rendered text contains CJK get a
  1.42×font-size line-height floor; non-CJK blocks keep the extracted style line height. This changes
  neither the extraction artifacts nor the ReaderModelV2 contract.
- **Console app shell and window opening** — the console is a full-height app shell that never scrolls
  the page: topbar + in-page paper viewer + collapsible bookmark sidebar with 240ms open/close,
  focus-mode give-way, 280–880px resizable width and an overlay drawer below 900px. DSH Desktop
  (Electron UA or `window.dshDesktop`) hands http(s) `window.open` to the system browser and returns
  null — Desktop makes exactly one call and treats null as success; web profiles make one popup attempt
  and only a blocked popup falls back in-page.
- **Readiness and quality gate** — a job is readable only when it is `completed`, the final alignment
  was written, `translated.html` exists and is not a render fallback, and the quality gate is not
  `blocked`; running jobs never expose ready flags and never auto-open a half-finished reader.
  `blocked` keeps the reader closed with reasons + a retry action, `warn` stays readable, and QA
  exceptions degrade to `warn` — never a failed job and never a fake `passed`.
- **Cross-window consistency is invalidation-only** — both windows announce `{kind,at}` on
  `BroadcastChannel('paper-translator')` after mutations and re-read the Host snapshot; the channel
  never carries business truth. Translation options are one shared localStorage key
  (`pt.translateOpts={targetLang,maxTerms}`) initialized from `health.defaults`.
- **Duplicate translation is rejected per document** — while a queued/running job exists for the same
  docId or resolved sourcePath, `POST /api/jobs` returns 409 with `existingJobId`; the guard is
  reserved synchronously and only guarantees safety within one process.
- **Per-job deletion** — `DELETE /api/jobs/<id>` only accepts settled jobs (queued/running must be
  cancelled first, 409); it removes the record and the job directory (symbolic links are not followed),
  clears batch references to that job id while keeping `sourcePath`, and never touches the document
  workspace's already aggregated outputs or `library.json`.

## Reference and context markers

The plugin uses a small set of visible and invisible markers. They are navigation/context aids, not a
second state store: every marker resolves against Host data and unknown ids render as text.

| Marker | Meaning |
|---|---|
| `[ev:<id>]` | Evidence citation; after the turn the Host resolves it into an NDJSON `citations {known,unknown}` event. The workbench renders it as a clickable chip that opens the evidence entry. |
| `[[block:<blockId>]]` | Jump the bilingual reader to that block (`PTCompare.focusBlock`); needs a translated document. |
| `[[file:<path>]]` | Open the document workspace file preview; paths outside the workspace fall back to a copy-path hint. |
| `[[note:<noteId>]]` | Switch the workbench to that note. |
| `[skill-context]`, `[graph-context]`, `[edge-context]`, `[article-context]`, `[attachments-context]`, `[file-memory]`, `[evidence-context]` | Budgeted context blocks injected into a note turn; they are reported as NDJSON frames (except `[evidence-context]`, which is part of the injected prefix) and stripped from visible user bubbles. `[file-memory]` sits after `[attachments-context]`. |
| `引用:` `句对:` `页:` `文本:` | Lines inside an `[edge-context]` block (seed/edge payload, sentence pair, page and text). |
| `关系:` `边传递:` `已删除父节点:` | Lines inside a `[graph-context]` parent chain (relation label, 500-character edge delta, tombstoned ancestor). |
| `[公式]` | Reader badge shown instead of raw LaTeX when KaTeX hydration fails for a formula span. |
| `…[truncated N bytes]` / `…[truncated]` | Code-point-safe clipping markers used by budgeted context blocks. |

## Platforms

The plugin runs locally and therefore depends on the machine: Python (with PyMuPDF) performs extraction
and rendering, and a Chromium-family browser prints the final PDF. The **Environment** tab checks both
and can install what is missing. Platform status: **Windows** is verified end-to-end on the maintainer
machine; **macOS** platform code paths are unit-tested and the mocked suite runs on the `macos-latest`
GitHub Actions runner, but a real DSH + PyMuPDF + Chrome run awaits **user verification**; **Linux** is
unverified and currently **not a maintenance target** — its platform detection code is retained and
the mocked `ubuntu-latest` CI branch still runs, but CI proves branches only, not a real run. No Linux
support is claimed. Every platform accepts source PDFs from the plugin workspace only; the macOS line
uses the same workspace-only rule (its earlier session-working-directory source root was removed).
Full matrix, discovery order, common install locations, troubleshooting and how to
submit macOS evidence: [PLATFORMS.md](PLATFORMS.md).

## Known limitations

- PyMuPDF is not bundled with DSH; the configured interpreter must provide it. The final PDF needs a
  local Chrome/Chromium/Edge; without one the renderer's fallback PDF is kept, and only HTML/Markdown
  are guaranteed.
- Display equations carry a best-effort, KaTeX-validated LaTeX string; heavily garbled text-layer
  geometry or complex multi-line derivations can be imperfect, but are never replaced with Unicode.
  Inline math comes from font/geometry conversion; heavily stacked inline fractions may be linearised.
  Scanned/image-only or encrypted PDFs need OCR and are not supported (hard failure with diagnostics).
- Per-block reading styles are additive best-effort metrics derived from the text layer. Known
  extraction defects still affect some PDFs: a two-column PDF with a very narrow gutter can be detected
  as one column and interleave the columns; reference sections are partitioned by heading/continuation
  rules and are not translated unless `translateReferences=true`; equations are forced to centered
  style and references to left alignment.
- Tables are deliberately embedded as the untouched original crop (translated captions only).
- An untranslated paper can only be read as its source PDF (plus an empty translation side); there is no
  LLM preview before a job exists. Word documents can be viewed/previewed but are not translatable
  (translation jobs only accept PDF).
- Real note sessions need the Harness `sessionController`/`approval` services; if the surrounding
  composition does not provide them, note creation reports `session.error`/503 instead of faking a
  session. Approval is always pinned to `never` (fail-closed), so out-of-workspace tool actions are
  rejected immediately. Note sessions are visible in the Harness session list, but “open in Harness”
  only returns the Host origin — deep links are gated.
- Each note node's transcript is derived from the Host session log, capped at the last 300 rows by
  default (a hard 800-request cap; no paging), so older history is unreachable. Note titles are
  deterministic (seed/edge first characters, a provisional first message, then a one-line summary after
  every successful turn); legacy placeholder titles are migrated lazily on the first notes list/detail
  read. Session archiving (archive/unarchive, never hard delete) is available over the HTTP API; there is
  no hard-delete path. Note JSON mutations run as per-note read→modify→write transactions in-process
  (cross-process writers are a theoretical gap). Notes and their sessions are retained under
  `<doc>/notes/` and `~/.dsh/sessions/`; deleting a document workspace does not clean up its Host
  session logs.
- The document graph reuses the note-agent permission envelope: graph tools are agent-scoped and an
  agent may only mutate its own subtree (403 `graph/forbidden`; HTTP user patches remain
  document-scoped). Per-node capability tokens are not implemented yet. A GraphPatch `updateNode
  {title}` writes both the graph and the note JSON title; if the note write fails it is only logged so
  the already-committed graph patch is not rolled back. Tombstoned nodes refuse writes.
- **Graph audit is a write precondition**: the per-op audit intent is appended before `graph.json` is
  saved. An audit failure aborts the patch with 503 `graph/audit-unavailable` and leaves graph.json/note
  JSON unchanged; a save failure appends a best-effort `audit/rollback` and rethrows. A missing audit
  backend is tolerated only for legacy/test compositions. The journal rotates at 2 MiB and keeps the
  newest 3 segments; `GET …/graph/audit` reads the live segment only (rotated segments are not readable
  over HTTP). Tombstone **purge** (`purgeNode`) permanently removes an already-tombstoned non-root node
  and its incident edges (the note file is deleted; audit entries are kept), but audit-segment rotation
  and orphan-session cleanup are still a later batch and are not implemented; real-scale reuse/GC
  behaviour is covered by mocked tests only.
- `GET …/graph` and `GET …/graph/export` run the idempotent backfill, which only creates missing
  nodes/edges; node/edge/query reads do not run it. `graph/query?start=` returns 404 for a
  deleted/unknown start by default and BFS filters deleted/dangling. Graph node/edge limits are
  500/2000. A `.bak` recovery can revert recent tombstones while the audit journal keeps the record.
  Drag-to-reparent is deliberately not implemented (parent picker instead); real drag/zoom/overlay feel
  and the 500/2000 limits at real scale are user acceptance.
- **Article access is budgeted and best-effort**: the article index is derived from the newest completed
  translation's ReaderModelV2 (completion/deletion invalidates it), so a paper without a completed job
  has no `[article-context]` and every article tool answers `article-not-ready`. `article_read`'s `page`
  starts at that page's first block and continues forward (not a page filter), and a quote-only seed
  beyond the block text cap can resolve to no slice (`matchedBy:'none'`). The HTTP routes never return
  whole block bodies.
- **Note attachments**: ≤20 files per note root and ≤ `maxUploadBytes` per file; uploads are one file
  per request (raw body + `?name=`), names are sanitized and same-name overwrites. Listing/URLs reuse
  the read-only document file-content route, so a file deleted from disk disappears from the list. The
  `[attachments-context]` block is omitted entirely when the note has no attachments.
- **File memory**: ≤100 entries per note root (the server counts every entry of the root, while the
  workbench counts the current note's visible entries, so a full root can reject an upload while the
  panel shows fewer than 100), ≤ `maxUploadBytes` per file, and 5000-character previews for text files
  only — PDFs/images/binaries keep an empty preview and are never parsed. There is no dedicated
  file-memory content-download route in this version: the workbench opens the text preview or shows a
  binary hint with the path, and the full content is reached through the note agent's file tools or
  `file_memory_read`. Inherited entries are shared (not copied), deleting detaches a note and only the
  last reference removes the payload; the graph shows the names as `kind:'file-memory'` workScene
  artifacts under the existing artifact caps, and no cross-window broadcast is sent for a memory
  change. Old note roots without the index read as empty.
- **Auto naming and edge labels are best-effort**: after a successful turn the Host makes up to two
  bounded model calls (node title, empty parent-edge label) with short timeouts; a failure falls back to
  a deterministic one-line title/label and never blocks the turn or `done`. `titleSource:'manual'`
  titles are never overwritten, an unchanged title reports `unchanged`, and empty edge labels may stay
  empty when the label call fails.
- **Graph console and pop-out window are clients, not a second backend**: creating a node posts the
  notes route and then runs the node's first turn, so it needs a working model route like any chat
  turn; the pop-out window follows browser popup rules and shares changes through `BroadcastChannel`.
- **Reference chips are best-effort navigation**: `[ev:]`/`[[block:]]`/`[[file:]]`/`[[note:]]` only work
  when the target exists (unknown ids render as text or a copy-id hint); `[[block:]]` needs a translated
  document and a successful block focus. Assistant text is always built with DOM nodes — model output
  is never assigned as HTML.
- The evidence tree reuses the same note-agent permission envelope: evidence tools are document-scoped,
  and per-node capability tokens are not implemented yet. `MAX_ENTRIES=2000` / `MAX_REFS=200` limits
  exist in code but have no automated boundary assertions yet (not presented as tested). Evidence query
  searches metadata plus small text bodies only (kind quote/note/derived/web and blob ≤128KB); larger
  text and binary payloads are metadata-only. Entries are not LLM-extracted from the paper automatically
  in this version.
- Word/Office preview needs the optional Harness `officeToPdf` service; without it the preview routes
  return `503` and the file can still be downloaded/opened externally.
- Document workspace files and the file panel are Host-managed only: there is no embedded editor and no
  file rename/move UI; the reserved bookkeeping files (`doc.json`, `source/link.json`,
  `output/job-*.json`, `output/preview/**`) are hidden from the browser. The plugin-managed trees
  `notes/`, `graph/` and `evidence/` are readable/listed but every write/delete/mkdir needs a one-shot
  user approval; pending approvals are process-memory only (a plugin reload drops them).
- The continuous structured reader is a reading view, not a synchronized block editor: the two columns
  scroll independently and are aligned only on demand (a one-shot double-click, or a hover pair change
  while Auto-align is on); alignment does not persist across zoom/split/resize. Structure is restored
  at block level from the extraction
  style — paragraph-level bold/italic runs are not preserved verbatim, tables stay as original crops.
  Approximate 1:N/N:M groups are marked; low-confidence alignment is never presented as 1:1; untranslated
  blocks are badged and never painted as a pair. Long documents render in lazily mounted 24-block
  segments (no window recycling). Printing renders and hydrates everything first, but the **two columns
  are not side-by-side on each printed page**: Chrome fragments the very tall two-column grid by column
  (source pages first, translation pages after) — a known followup.
- Unlimited budgets (`0`) remove the plugin-side caps, not the provider's: a very large paper or note
  corpus is then sent in one request and can still hit a model's context/output limit, so a positive
  batch/context cap remains available in the Models tab. Multi-agent collaboration is not implemented;
  every stage runs on the configured single route.
- The reader requires `ReaderModelV2` (`version:2`): a v1 payload gets a readable “outdated reader data”
  state in `reader.html` and the workbench falls back to the `reader.html` iframe for 404/409/v1/mount
  failures. The failed-job → `reader.html` fallback path is covered only by static/HTTP-mock evidence.
- Vision equation rebuild and the visual quality gate require a model route that declares image input
  and a working `python/pages_to_png.py`; when either is unavailable the equation stage falls back to
  the legacy *auto* policy with `vision_available=false` and QA degrades to deterministic checks only
  (`warn`). Visual QA issues are advisory; real visual quality still needs user acceptance. A display
  equation that ends as `image_fallback` is a `warn`, not a clean pass.
- The translation-integrity predicate deliberately excludes verbatim-like extraction artefacts from the
  untranslated denominator; normal paragraphs and word-shaped headings stay countable, the excluded
  count is reported as `verbatimExcluded`, and the gate uses the same predicate, so denominator changes
  are explainable but not silently hidden.
- The quality gate intentionally keeps `translated.html`-missing and renderer-fallback documents
  unreadable (`blocked`); this is a product decision, not a bug. A `blocked` job stays completed and its
  artifacts remain on disk, and the reader offers an explicit “still read the translation (quality
  warning)” path.
- A very tall portrait figure can occupy most/all of one A4 page; the layout never rotates it to fit.
  One job runs at a time (the rest queue) to keep local CPU and API use bounded.
- Glossary web verification is best-effort: search providers differ by deployment, every term gets one
  merged query, and terms with no usable source are kept with empty `sources`. The model decides the
  term count by default (`maxTerms: 0`).
- The legacy reader note chat (job-scoped `notes.json` + `/api/jobs/<id>/notes…`) is an isolated reading
  sub-context, not a second main agent. New workbench notes use real document-scoped sessions instead.
- Legacy notes are stored per job in `notes.json`; note delete is available over the API but the reader
  currently exposes create/edit/child/reply, not a delete button.
- The workbench right-click menu is a custom DOM menu on the reader view (the browser native context
  menu cannot be extended by a page); right-click inside an embedded PDF/Word iframe cannot be
  intercepted (browser security boundary). Below ~900px width the right sidebar is hidden by the
  responsive rule (by design).
- The runtime skill dock is a plugin-internal feature, not a global skill manager: it edits only the
  plugin's own store (disk-safety caps only, not injection caps), does not edit skill `references`
  (seed references are preserved read-only), and injection itself has no character budget and is never
  truncated. Corrupt-store recovery and concurrent writes are covered by mocked tests only.
- Reading typography is a readability correction, not extraction truth. On machines where only a
  variable Noto Serif SC face is installed, Chromium's PDF backend can embed CJK text as Type3 outlines
  (searchable, Regular-looking, larger file); the PyMuPDF fallback PDF embeds a Regular CJK face (never
  a heavy/black cut).
- The console sidebar and window opening are UI behaviour, not a second state backend. On DSH Desktop
  the plugin cannot observe whether the system browser actually opened the window — it makes exactly
  one `window.open` call and treats the shell's null return as success by design. Real Electron
  hand-off visuals, OS window management, multi-monitor placement and pixel-level visual preferences
  remain user acceptance.
- Cross-window consistency uses invalidations, not a push API: there is no SSE/WebSocket channel. The
  duplicate-translation guard is per-process only (multiple Host instances sharing one workspace are not
  supported), and batch-entry status is recomputed from the remaining jobs; a real batch
  resume/guard combination is covered by mocked tests only.
- The standalone window is optional: the console works fully with the in-page viewer. It relies on the
  Desktop shell handing http(s) URLs to the system browser or on a same-origin popup on the web; the
  right-rail dock alternative is reserved but not implemented.
- `workbench.html` (like `reader.html`) is a public static page: it carries no private data but sets no
  frame-ancestors restriction, so a hostile page could embed it and induce clicks on its buttons; APIs
  still require same-origin request metadata.
- `workbench.css` / `workbench.js` / `workbench-notes.css` / `compare.css` / `compare.js` /
  `doc-reader.css` / `doc-reader.js` / `graph-view.css` / `graph-view.js` / `graph-console.js` /
  `graph-window.js` / `notes-refs.js` / `skill-picker.css` / `skill-picker.js` are served with a 24h
  cache while HTML entry points (`workbench.html`, `reader.html`, `graph-window.html`) are `no-store`;
  bump the HTML `?v=` query when changing those assets.

## Development, tests and CI

Repository layout: `index.js` + `lib/` (Host: jobs, library, reader model, notes, graph, evidence,
article access, file memory, skills, naming, model settings), `client.js` (console), `assets/`
(workbench, reader, graph console/window, shared renderer), `python/` (PyMuPDF extraction + renderer),
`tools/` (mocked offline tests and CI helpers), `.github/workflows/` (CI, the automated Windows
release and the paused npm publish), `docs/` (environment, platforms and this reference).

```bash
npm test                # = node tools/run-tests.mjs (mocked offline suite)
npm run hygiene         # repository hygiene gate (no real papers, machine paths or secrets)
npm run workflows       # GitHub Actions YAML lint
npm run pack:check      # npm pack --dry-run audit of the published tarball
npm run ci              # all of the above
```

- `node tools/run-tests.mjs` runs the explicit test manifest serially and reports one aggregate exit
  code; pass a substring (`node tools/run-tests.mjs graph`) to run a subset, or run a single file
  directly. `PT_REQUIRE_ALL_TESTS=1` is the strict CI mode: a manifest test that is missing from the
  checkout fails the run instead of being skipped.
- Only `tools/test_pipeline.mjs` is excluded on purpose: it needs a real local Python +
  PyMuPDF/Chromium toolchain and an external paper, so it is covered by the live pipeline smoke test
  instead. Every other test is self-contained: `tools/test_host.mjs` prefers the workspace paper when
  present (`PT_TEST_PDF`) and otherwise falls back to the bundled synthetic fixture
  `tools/fixtures/sample-paper.pdf`, so it runs offline inside the checkout and in CI.
- The suite is mocked/offline: Node built-ins, temp directories, bundled fixtures and fake services
  only — no DSH Host, browser or model call is required. Platform-specific behaviour is covered by
  `tools/test_platform.mjs` (venv paths, interpreter/browser candidates, `resolvePython`/`resolveChrome`
  ordering, headless-Chrome argv, workspace path rules) and the model configuration by
  `tools/test_model_settings.mjs`; the Models panel is covered by `tools/test_models_ui.mjs` and the
  reader Auto-align/highlight contract by `tools/test_reader_align.mjs` (static source checks plus a
  DOM-shim behavioural test). The persistent file memory is covered at the storage layer by
  `tools/test_file_memory.mjs` (overwrite, 100-entry limit, previews, inheritance, reference-counted
  detach, path escapes, atomic and concurrent writes, old-data empty read), through the real note
  routes, tools and graph artifacts in `tools/test_host.mjs`, and the notes-panel UI by
  `tools/test_workbench_memory.mjs` (static + DOM-shim behaviour).
- CI (`.github/workflows/ci.yml`) runs on every push/PR with two jobs: `verify` on ubuntu-latest with a
  Node 20 / 22 / 24 matrix (workflow-YAML lint, `node --check` over every tracked `.js`/`.mjs`,
  `python -m py_compile`, the mocked suite in strict mode, the repository hygiene gate and the npm
  tarball audit), and `cross-platform` on `ubuntu-latest` / `macos-latest` / `windows-latest` with
  Node 22 + Python 3.12 (the same static checks, `tools/test_platform.mjs`, the strict mocked suite and
  hygiene). The cross-platform job proves the platform branches and the mocked suite only — it does not
  start DSH, PyMuPDF or Chrome.
- Publish (`.github/workflows/publish.yml`) runs on `v*` tags but excludes `v*-macos` (the macOS line
  has its own release workflow; a manual dispatch also runs the checks and publishes only when its
  `publish` input is literally `publish`): it verifies that the tag equals `v` + `package.json`
  version, runs the same tests/hygiene/pack checks, then publishes with
  `npm publish --provenance --access public`. When the `NPM_TOKEN` secret is missing it prints a skip
  notice and still succeeds; add the secret and re-run to publish.
- **Windows releases are automated.** `.github/workflows/release-windows.yml` listens for `v*` tags
  (excluding `v*-macos`) and for a manual `workflow_dispatch` with an existing tag: both jobs check
  out that tag, verify the tag equals `v` + `package.json` version, run the workflow lint,
  `node --check`/`py_compile`, the strict mocked suite and the hygiene gate on Windows, then build
  `dsh-paper-translator-<version>-windows.tgz` + `.sha256` on Ubuntu and create or update the
  `(Windows)` release (`gh release create --verify-tag`; an existing release only gets its assets
  replaced with `--clobber` and its canonical title enforced, historical notes are kept). The asset is
  always built from the tag commit, never from a branch HEAD. See [RELEASES.md](RELEASES.md).
- **Current distribution is GitHub Releases, not npm.** npm publishing is paused, so each release page
  carries a platform-labelled downloadable tarball (for example
  `dsh-paper-translator-1.14.3-windows.tgz` under *dsh-paper-translator 1.14.3 (Windows)*). Release
  titles and asset names always name the platform; the macOS line publishes
  `dsh-paper-translator-<version>-macos.tgz` as a separate `(macOS)` release after it adapts the same
  version, and no Linux build is published for this version. Install the tarball as a local DSH package
  (`dsh plugin --profile <name> add <path-to-tgz>`, or the Plugins page's local-path install), then
  reload DSH.
- `assets/reader-sample.json` is a **fully synthetic demo sample** (a 2-page fictional paper) used by
  `reader.html?mock=1`; it contains no material from any real publication. The repository ships no user
  papers, jobs or notes.
- `tools/ci/check-repo-hygiene.mjs` scans tracked files for real-paper/job traces, absolute machine
  paths and credentials; `tools/ci/check-pack-contents.mjs` asserts the npm tarball contains only the
  intended files. Both run in CI, so a leak fails the build.
- Real-Host API/UI verification and headless-browser checks are one-off batch artifacts kept outside the
  published package; user/OS-level visual acceptance remains manual.
