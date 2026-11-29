# Paper PDF Translator

English | [简体中文](README.zh-CN.md)

Paper PDF translation, material library and bilingual reading workbench for DeepSeek Harness:
formula-aware extraction, web-verified terminology, LaTeX-typeset PDF/HTML/Markdown,
document-scoped notes with a host-authoritative graph and evidence tree.

Configure the translation and note-assistant models, reasoning tier, batching/concurrency, context
budgets (unlimited by default) and provider API keys in the plugin's Models tab; translation and note
turns send the paper text you provide to the selected model route.

Paper files, notes and outputs stay in the plugin workspace, and external network access is
limited to terminology web search and user-requested paper downloads. Windows is verified
end-to-end; macOS awaits real-DSH user verification; Linux is unverified and currently not a
maintained target (platform code paths are unit-tested and the mocked suite runs in CI, which proves
branches only); scanned/image-only PDFs need OCR and are not supported.

Repository: <https://github.com/page996/ToTranslateDSH> · License: MIT · Requires DSH >= 0.2.2-rc.5.

## Install

Current release: **1.12.0**. The code is platform-neutral plain JavaScript plus the Python scripts
it spawns, but the published assets are labelled by the platform they were validated on: the
already-published **Windows** release (`dsh-paper-translator-1.12.0-windows.tgz`) is unchanged, and
this macOS adaptation ships the **same version number** as a separate `(macOS)` release
(`dsh-paper-translator-1.12.0-macos.tgz`). What is platform-specific is the local runtime, and the
plugin detects it on every start instead of bundling or hardcoding it. See
[Platforms](#platforms) for the evidence level of each platform.

Distribution is currently through GitHub Releases while npm publishing is unavailable:

1. macOS: download `dsh-paper-translator-1.12.0-macos.tgz` from the **(macOS)** release on the
   [releases page](https://github.com/page996/ToTranslateDSH/releases). Windows: the existing
   `dsh-paper-translator-1.12.0-windows.tgz` from its own release is unchanged.
2. Install it as a local DSH package, for example:
   ```bash
   dsh plugin --profile <name> add <path-to-tgz>
   ```
   or use the local-path install in the DSH Plugins page.
3. Reload DSH (or reopen the plugin page) and open the plugin's **Environment** tab. Every start
   re-checks Python, PyMuPDF and the Chromium-family browser; missing items are installed from that
   panel with one click, so a machine that never had a Python development setup is walked through it
   instead of failing at the first translation.

The package is named `@page996/dsh-paper-translator`; npm registry publishing is paused for now.

## Quick start (60 seconds)

1. Reload DSH, open the plugin page and switch to the sidebar **Environment** tab. The dependency
   check runs automatically; install the missing Python/PyMuPDF items there (a Chromium-family
   browser is optional but required for PDF output).
2. Optional: open the **Models** tab and choose the translation model, reasoning tier
   (Default/Low/High/Max), batches/concurrency, note context budgets and API keys. Budgets default to
   “unlimited” (stored as `0`) and every budget has a one-click generous preset; empty model fields
   mean “follow the DSH default”.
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
- **Continuous bilingual reader** — two independently scrolling paper columns that restore headings,
  fonts, indents, lists, figures and tables; a left click selects the sentence pair (right-click menu
  unchanged), double-clicking a sentence — or hovering it while **Auto-align** is on — scrolls the
  opposite column so both first lines share one height, and the yellow highlight band stays inside the
  text line instead of covering the neighbouring lines.
  [Details](docs/DETAIL.md#continuous-bilingual-reader)
- **Document-scoped notes** — every note node is a real DSH session with on-demand article access,
  multi-file attachments, clickable reference chips and post-turn title refresh.
  [Details](docs/DETAIL.md#document-scoped-notes)
- **Document graph and evidence tree** — a host-authoritative note graph with tombstones and an
  append-only mutation journal, plus a content-addressed evidence tree shared by all notes.
  [Details](docs/DETAIL.md#document-graph-and-evidence-tree)
- **Model settings and API keys** — translation and note-assistant models, the Default/Low/High/Max
  reasoning tier, unlimited-by-default budgets with generous presets, batching/concurrency, and
  provider API keys in one **Models** tab.
  [Details](docs/DETAIL.md#model-settings-and-api-keys)

## Model configuration

The sidebar **Models** tab configures the translation model (provider, model, reasoning tier,
per-stage overrides, batch chars/blocks and concurrency) and the note-assistant model (provider,
model, reasoning tier, four context budgets and turn timeout), plus provider **API keys**.

- Reasoning tier choices are **Default / Low / High / Max** (stored as `''/low/high/max`); the legacy
  `off` value is migrated to Default. Multi-agent collaboration is **not implemented** in this
  release: there are no agent-team controls and both pipelines run on the configured single route.
- Budgets are **unlimited by default** (`0`): translation batch chars/blocks, the four note context
  budgets and the note turn timeout. `0` means “translate/inject without a cap”, not “off”. Ranges:
  batch chars and each context budget `0–1000000`, batch blocks `0–1000`, note turn timeout
  `0–1440` minutes, concurrency `1–32` (default `8`).
- Each budget has an **Unlimited** checkbox (checked = `0`) and a **Generous preset** button that fills
  bounded values in one click: batch chars `60000`, blocks `100`, concurrency `8`; context
  `200000`/`200000`/`200000`/`100000` bytes; turn timeout `120` minutes.
- Settings are stored in the plugin data directory (`<workspace>/.dsh-paper-translator/model-config.json`)
  and take effect without a plugin reload; empty model fields keep following the DSH default route.
  Tuned values are preserved on upgrade, while an untouched set of old default budgets is upgraded to
  the new unlimited defaults.
- API keys are written to the DSH credential store, never logged and never returned to the browser;
  a provider without a declared credential reference must be configured in the DSH Models settings.
- The panel requires plugin **1.12.0**; on an older Host it shows a graceful “not enabled” state.
- This release has no connectivity test button: the configured route is exercised by the first real
  translation or note turn. Full field list and validation rules:
  [DETAIL → Model settings and API keys](docs/DETAIL.md#model-settings-and-api-keys).

## Platforms

| Platform | Status | Evidence |
|---|---|---|
| Windows | **Verified** | Full pipeline on the maintainer machine: DSH host, Python/PyMuPDF extraction, headless-Chrome PDF. |
| macOS | **Verified (1.12.0)** | Real DSH Desktop host (arm64): live environment check found the local Python and Chrome, the full extract → translate → render → PDF pipeline passed with a real PyMuPDF extraction and a headless-Chrome PDF, and the mocked suite plus platform assertions pass on the same machine. |
| Linux | **Unverified, not maintained** | Not tested in this release and currently not a maintenance target. The platform detection code and the mocked `ubuntu-latest` CI branch are retained, but CI proves branches only, not a real run. |

### Release lines

Windows and macOS are two version-aligned release lines that are tested and published independently:
Windows on `main` (`ci.yml`, tag `v<version>`, `-windows.tgz`) and macOS on `macos-<version>`
(`ci-macos.yml`, tag `v<version>-macos`, `-macos.tgz`, gated by a real macOS toolchain job). Rules,
CI job layout and the maintenance playbook live in [docs/RELEASES.md](docs/RELEASES.md).

The plugin runs on a local Python 3.8+ interpreter (the floor is enforced and reported in the
Environment panel; 3.10+ recommended) and a Chromium-family browser for PDF output (without a browser
only HTML and Markdown are produced). The private virtual environment uses `Scripts\python.exe` on
Windows and `bin/python` on macOS/Linux. Nothing about the machine is compiled in: the interpreter,
the browser and the workspace are discovered per host and per start. See
[docs/PLATFORMS.md](docs/PLATFORMS.md) for discovery order, common install locations and
troubleshooting.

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
