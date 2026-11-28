# Paper PDF Translator

English | [简体中文](README.zh-CN.md)

Paper PDF translation, material library and bilingual reading workbench for DeepSeek Harness:
formula-aware extraction, web-verified terminology, LaTeX-typeset PDF/HTML/Markdown,
document-scoped notes with a host-authoritative graph and evidence tree.

Configure the translation and note-assistant models, reasoning effort, batching, context budgets
and provider API keys in the plugin's Models tab; translation and note turns send the paper text
you provide to the selected model route.

Paper files, notes and outputs stay in the plugin workspace, and external network access is
limited to terminology web search and user-requested paper downloads. Windows is verified
end-to-end while macOS/Linux real DSH runs are not yet verified (platform code paths are
unit-tested and the mocked suite runs in CI); scanned/image-only PDFs need OCR and are not
supported.

Repository: <https://github.com/page996/ToTranslateDSH> · License: MIT · Requires DSH >= 0.2.2-rc.5.

## Install

Current release: **1.11.0**.

```bash
dsh plugin --profile <name> add @page996/dsh-paper-translator
```

The package is published in the `@page996` scope as `@page996/dsh-paper-translator`. The unscoped
npm name `dsh-paper-translator` is already used by another author, so the scoped name is canonical
and may change in a future release.

## Quick start (60 seconds)

1. Reload DSH, open the plugin page and switch to the sidebar **Environment** tab. The dependency
   check runs automatically; install the missing Python/PyMuPDF items there (a Chromium-family
   browser is optional but required for PDF output).
2. Optional: open the **Models** tab and choose the translation model, reasoning effort,
   batching/concurrency, note context budgets and API keys. Empty model fields mean “follow the
   DSH default”.
3. Upload a paper PDF in the **Library**, click it to open the in-page viewer, choose the target
   language and start the translation.
4. Follow the job in **Jobs & queue**; when it completes, read the side-by-side bilingual result in
   the console viewer or the optional workbench window.

## What it does

- **Formula-aware extraction** — PyMuPDF text-layer extraction in reading order, display-equation
  detection from math fonts/geometry, and per-block reading styles that restore document structure.
  [Details](docs/DETAIL.md#formula-aware-extraction)
- **Web-verified terminology** — one `web.search` per key term, a model-chosen term count, and a
  glossary of term / translation / domain / definition / usage / sources.
  [Details](docs/DETAIL.md#web-verified-terminology)
- **Translation with integrity audit** — batched block translation with placeholder protection and
  a second audit round, so formulas, citations, numbers and URLs are never silently lost.
  [Details](docs/DETAIL.md#translation-with-integrity-audit)
- **Equation repair and quality gate** — inline-math repair, vision-based display-equation rebuild
  with a deterministic fallback, and a deterministic + visual quality gate.
  [Details](docs/DETAIL.md#equation-repair-and-quality-gate)
- **LaTeX rendering and PDF** — a self-contained print HTML with job-local KaTeX and original crops,
  printed to `translated.pdf` by headless Chromium (HTML, Markdown and audit metadata included).
  [Details](docs/DETAIL.md#latex-rendering-and-pdf)
- **Material library and document workspace** — nested folders, PDF/Word upload, a per-document
  workspace with complete outputs, and a guarded file API with one-shot approvals.
  [Details](docs/DETAIL.md#material-library-and-document-workspace)
- **Continuous bilingual reader** — a host-built ReaderModelV2 rendered as two independently
  scrolling paper columns that restore headings, fonts, indents, lists, figures and tables.
  [Details](docs/DETAIL.md#continuous-bilingual-reader)
- **Document-scoped notes** — every note node is a real DSH session with bounded article access,
  multi-file attachments, clickable reference chips and post-turn title refresh.
  [Details](docs/DETAIL.md#document-scoped-notes)
- **Document graph and evidence tree** — a host-authoritative note graph with tombstones and an
  append-only mutation journal, plus a content-addressed evidence tree shared by all notes.
  [Details](docs/DETAIL.md#document-graph-and-evidence-tree)
- **Model settings and API keys** — translation and note-assistant models, reasoning effort,
  batching, context budgets and provider API keys in one **Models** tab.
  [Details](docs/DETAIL.md#model-settings-and-api-keys)

## Model configuration

The sidebar **Models** tab configures the translation model (provider, model, reasoning effort,
per-stage overrides, batch chars/blocks and concurrency) and the note-assistant model (provider,
model, reasoning, four context budgets and turn timeout), plus provider **API keys**.

- Settings are stored in the plugin data directory (`<workspace>/.dsh-paper-translator/model-config.json`)
  and take effect without a plugin reload; empty model fields keep following the DSH default route.
- API keys are written to the DSH credential store, never logged and never returned to the browser;
  a provider without a declared credential reference must be configured in the DSH Models settings.
- The panel requires plugin **1.11.0**; on an older Host it shows a graceful “not enabled” state.
- This release has no connectivity test button: the configured route is exercised by the first real
  translation or note turn. Full field list and validation rules:
  [DETAIL → Model settings and API keys](docs/DETAIL.md#model-settings-and-api-keys).

## Platforms

| Platform | Status | Evidence |
|---|---|---|
| Windows | **Verified** | Full pipeline on the maintainer machine: DSH host, Python/PyMuPDF extraction, headless-Chrome PDF. |
| macOS | **CI-tested, mocked layer** | Platform code paths are unit-tested; the mocked suite runs on `macos-latest` in CI. A real DSH + PyMuPDF + Chrome run is **not verified**. |
| Linux | **CI-tested, mocked layer** | Same as macOS, run on `ubuntu-latest` in CI. A real DSH + PyMuPDF + Chrome run is **not verified**. |

The plugin runs on local Python 3.8+ (3.10+ recommended) and a Chromium-family browser for PDF
output (without a browser only HTML and Markdown are produced). The private virtual environment uses
`Scripts\python.exe` on Windows and `bin/python` on macOS/Linux. See
[docs/PLATFORMS.md](docs/PLATFORMS.md) for discovery order, common install locations and how to
report macOS/Linux evidence.

## Documentation

| Document | Contents |
|---|---|
| [docs/DETAIL.md](docs/DETAIL.md) | Full reference: capabilities, architecture, HTTP API, configuration, data layout, contracts, limitations. |
| [docs/PLATFORMS.md](docs/PLATFORMS.md) | Platform support matrix, interpreter/browser discovery, evidence layers, troubleshooting. |
| [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md) | Environment self-check, dependency list, install target, mirrors and overrides. |
| [docs/README.md](docs/README.md) | Packaged documentation index. |
| [README.zh-CN.md](README.zh-CN.md) | 简体中文入口页（Simplified Chinese landing page）。 |

## License

MIT. See [LICENSE](LICENSE). Source and issues: <https://github.com/page996/ToTranslateDSH>.
