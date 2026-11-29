# Platform support / 平台支持

[Back to English README](../README.md) · [中文入口页](../README.zh-CN.md) · [Detailed reference](DETAIL.md) · [Environment](ENVIRONMENT.md)

This plugin runs locally: Python (with PyMuPDF) extracts and renders the paper, and a
Chromium-family browser prints the final PDF. Platform support therefore depends on what the
machine provides, and it is described here in **evidence layers** instead of a binary
supported/unsupported label.

## Support matrix

| Platform | Status | What is verified | Notes |
|---|---|---|---|
| Windows | **Verified** | Full pipeline on the maintainer's machine: DSH host, `python/env_probe.py` detection, PyMuPDF extraction, headless-Chrome PDF print, and the full mocked suite. | The reference platform. |
| macOS | **Verified (1.12.0 macOS build)** | Real DSH Desktop host on macOS 27 (arm64): live environment detection (local Python 3.9.6 + PyMuPDF 1.26.5, Google Chrome 156); a full 15-page paper translated end-to-end through the material library (112/112 blocks, 14 glossary terms, headless-Chrome `translated.pdf`); a six-node real notes/随笔 tree with its graph; the `tools/test_pipeline.mjs` end-to-end run, the full mocked suite and `tools/test_platform.mjs`. | The Windows 1.12.0 release stays unchanged; macOS ships as a separate `(macOS)` release with the same version number. See *macOS verification run* below. |
| Linux | **Unverified, not maintained** | Not tested in this release and currently not a maintenance target. The platform detection code and the mocked `ubuntu-latest` CI branch are retained. | The CI job proves branches only, not a real run. No Linux support is claimed. |

CI (`verify` / `cross-platform`, including the `macos-latest` cross-platform job) proves platform
branches and mocked behaviour only: those jobs do not start DSH and do not run PyMuPDF or Chrome. The
macOS release line's separate `macos-toolchain` job (`ci-macos.yml`) *does* install PyMuPDF on
`macos-latest` and run the real env-probe/extract/render/headless-Chrome gate; the macOS row above
comes from a real DSH installation on the platform. The Linux detection candidates below are kept so
the existing code paths keep working; they are not a support statement for this release.

### What the plugin never assumes

There is no bundled interpreter and no hardcoded machine path. Every start re-runs the environment
check (`GET /paper-translator/api/env`), so an interpreter, PyMuPDF or a browser that was installed
(or removed) after the last launch is picked up immediately, and anything missing is installed from
the plugin's **Environment** panel instead of failing later inside a job.

## Runtime requirements

| Requirement | Detail |
|---|---|
| Python | 3.8+ (3.10+ recommended). The floor is enforced: an older interpreter fails the environment gate with an actionable hint instead of failing inside a script. The plugin does not bundle an interpreter — it uses the machine's own, including the runtime shipped with DSH Desktop when nothing else is installed. |
| PyMuPDF | `PyMuPDF>=1.24,<2` (`import fitz`). The **Environment** tab can install it into the plugin's private virtual environment. |
| Chromium-family browser | Chrome / Edge / Chromium / Brave. Optional: without one, only HTML and Markdown are produced and the PDF step is skipped (degraded, never blocking). |
| Fonts (optional) | The delivered PDF is printed by Chromium, which uses the system CJK fonts through the CSS stack (`Songti SC` / `PingFang SC` / `Hiragino Sans GB` on macOS, `Microsoft YaHei` / `SimSun` on Windows, Noto CJK on Linux). The PyMuPDF **fallback** PDF embeds a real CJK file: Noto Serif SC when installed, otherwise the platform face (`Hiragino Sans GB.ttc` / `Arial Unicode.ttf` on macOS, `simsun.ttc` on Windows), with a clear warning when none is embeddable. |

The private virtual environment lives at `<workspace>/.dsh-paper-translator/python-env` by default
and can be changed (`pythonEnvDir`) or replaced by an already-installed interpreter. Inside that
environment the interpreter path is `Scripts\python.exe` on Windows and `bin/python` on
macOS/Linux; pip is always invoked as `<python> -m pip install …`, so the POSIX layout works
unchanged.

On macOS there is one extra step when the base interpreter lives inside an `.app` bundle (for example
the runtime shipped with DSH Desktop): that interpreter is signed with the app's Team ID under the
hardened runtime and refuses to load a pip wheel, so the panel creates the venv with `--copies` and
ad-hoc re-signs the **private copy** (`codesign --force --sign -`). Only
`<workspace>/.dsh-paper-translator/python-env` is touched; the installed application is never
modified.

## How to specify a path

Explicit values always win over detection:

- Plugin config: `pythonPath`, `chromePath`, `pythonEnvDir`, `pipMirror` (see
  [ENVIRONMENT.md](ENVIRONMENT.md)).
- Environment variables for the browser: `DSH_CHROME_PATH` (checked first) and `CHROME_PATH`.

## Common install locations (reference, not exhaustive)

These are the locations the plugin probes after `PATH`; install elsewhere and point
`pythonPath` / `chromePath` at it if your setup differs.

**Python**

- Windows: `%LOCALAPPDATA%\Programs\Python\Python3*`, `%ProgramFiles%\Python\Python3*` (version
  descending), then `C:\Python313` … `C:\Python310`.
- macOS: `$DSH_PRIMARY_RUNTIME/dependencies/python/bin/python3` (the runtime shipped with DSH
  Desktop, probed first because it is the one interpreter a clean Mac always has),
  `/opt/homebrew/bin/python3` (Apple Silicon Homebrew), `/usr/local/bin/python3` (Intel
  Homebrew / python.org), `/usr/bin/python3` (Xcode Command Line Tools), `/opt/local/bin/python3`
  (MacPorts), `/Library/Frameworks/Python.framework/Versions/3.13|3.12|3.11/bin/python3`.
- Linux: `/usr/bin/python3`, `/usr/local/bin/python3`, `/bin/python3`, and versioned
  `/usr/bin/python3.13|3.12|3.11|3.10`.

**Chromium-family browser**

- Windows: `C:\Program Files\Google\Chrome\Application\chrome.exe`,
  `C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
  `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`, the same structure for Microsoft Edge,
  `C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`,
  `C:\Program Files\Chromium\Application\chrome.exe`.
- macOS: `/Applications/Google Chrome.app`, `/Applications/Microsoft Edge.app`,
  `/Applications/Chromium.app`, `/Applications/Brave Browser.app` (executable under
  `Contents/MacOS/<name>`), and the same apps under `$HOME/Applications`.
- Linux: `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`, `/usr/bin/chromium`,
  `/usr/bin/chromium-browser`, `/usr/bin/microsoft-edge`, `/usr/bin/brave-browser`,
  `/opt/google/chrome/chrome`, `/snap/bin/chromium`.
- Finally the plugin tries these names on `PATH`: `google-chrome`, `google-chrome-stable`,
  `chromium`, `chromium-browser`, `chrome`, `msedge`, `microsoft-edge`, `brave-browser`.

Python discovery order is: configured `pythonPath` → PATH command (`py`, `python` on Windows;
`python3`, `python` on macOS/Linux) → the runtime shipped with DSH Desktop, detected live from
`DSH_PRIMARY_RUNTIME` / Electron's resources path (`<runtime>/dependencies/python/bin/python3` on
macOS, `…/python.exe` on Windows) → the common locations above.

Discovery takes the first candidate that **already satisfies the required modules**, not merely the
first one that starts, and keeps the first runnable interpreter only as the base for the install flow.
This matters because the interpreter decides the PyMuPDF build, and a build change moves inline-math
span boundaries: measured on the same 15-page paper with PyMuPDF 1.26.5 (Python 3.9) and 1.28.2
(Python 3.12), the block structure and every equation's LaTeX were identical, 162/170 block texts were
byte-identical, and the 8 differences were only inline-span boundaries (`\(N=6\)` vs `\(N=\) 6`).
Once the private venv exists it is used on every run, so an installed machine keeps one interpreter
until the user changes it in the Environment panel.

On macOS, `/usr/bin/python3` is skipped on purpose when the Command Line Tools are not installed:
that path is an Apple shim that pops a modal installer dialog, so discovery moves on to a usable
interpreter instead of interrupting a background check.

## Environment self-check

Open the plugin page → **Environment** tab and press recheck. The report is also available from
`GET /paper-translator/api/env`. Useful fields when reporting a problem:

- `platform` / `arch` — the OS and CPU architecture the Host runs on.
- `python.path`, `python.version`, `python.source`, `python.isVenv` — which interpreter was found
  and how.
- `items` — one row per requirement (`python`, `pymupdf`, `chromium`, …) with `status`, `path`,
  `source`, and for the browser `product`.
- `install.mode` / `install.dir` / `install.venvPython` — where the plugin's virtual environment
  is (or would be), in the platform's own path form.
- `blocking` / `degraded` / `needsInstall` — what is currently missing and whether it blocks
  translation.

## Evidence and limits

Three layers, from strongest to weakest:

1. **Windows — verified end-to-end** on the maintainer's machine (DSH host, real interpreter
   detection, PyMuPDF extraction, headless-Chrome PDF).
2. **macOS — verified end-to-end** (plugin 1.12.0) on a real DSH Desktop installation; see the run
   below. This covers interpreter/browser discovery, PyMuPDF extraction, KaTeX rendering, the
   headless-Chrome PDF and the real pipeline test.
3. **CI runners (macOS/Linux) — mocked layer** — unit tests, static checks and the mocked suite run
   on `macos-latest` / `ubuntu-latest`. This proves the platform code paths, not a real run.

### macOS verification run (plugin 1.12.0)

| Item | Value |
|---|---|
| OS / CPU | macOS 27 (Darwin 27.2.0), arm64 |
| DSH | DeepSeek Harness Desktop 0.2.2-rc.5, profile `desktop` |
| Plugin | `@page996/dsh-paper-translator` 1.12.0, installed as a local package |
| Environment report | `platform: darwin`, `arch: arm64`, `python: /Library/Developer/CommandLineTools/usr/bin/python3` (3.9.6, source `PATH`), PyMuPDF 1.26.5, `chromium: /Applications/Google Chrome.app/Contents/MacOS/Google Chrome` (product `chrome`), `blocking: []`, `degraded: []` |
| Real extraction | 15-page arXiv paper → 170 blocks (73 paragraphs, 24 headings, 5 equations, 5 figures, 4 tables, 41 references), 5/5 KaTeX-safe equations |
| Real translation job (material library) | Full paper through the real pipeline on the live model route: 112/112 text blocks translated (one split-retry batch and one audit round), 14 glossary terms with 13 web-verified, 5 equations, `translated.pdf` printed by `chromium-headless-katex`, 16 pages; 331 s end-to-end; `verify_extraction` PASS (379 checks), `verify_render` PASS (21 checks, 58 formula bands, median glyph 11.31 pt) |
| Real notes / 随笔 system | A six-node tree built from self-designed questions (root overview → scale-dot-product formula → multi-head detail; root → BLEU/training-cost results → ablation study; plus an evidence-writing child): every node is a real DSH session with scope-local article tools, auto-named from its question; the host-authoritative graph reported 6 nodes / 5 edges; note detail returned a 39-message transcript; the last turn used `article_segment` / `article_search` / `article_read` / `evidence_add` / `evidence_query` / `graph_query` and left one content-addressed evidence entry (`ev_901d4c51e6d21f3d`, tags `bleu`, `training-cost`) with 1 link in the document evidence tree |
| Tests | `node tools/test_platform.mjs` (19 checks), `PT_REQUIRE_ALL_TESTS=1 node tools/run-tests.mjs` (21 suites), `node tools/test_pipeline.mjs` (real Python + real Chrome end-to-end) all pass |

**Linux real runtime — unverified and not a maintained target** — its detection code is retained,
but this release does not maintain Linux and makes no Linux support claim. To report evidence for a
different machine, the same four items above are enough (the platform test, the mocked suite, the
Environment report and one non-private extract → render → PDF run).

### macOS release and maintenance

This macOS adaptation lives on its own branch and never edits the Windows release:

| Rule | Detail |
|---|---|
| Version | Always identical to the Windows release (`package.json` `version`). The macOS build is published under `v<version>-macos` as `dsh-paper-translator-<version>-macos.tgz`, so an existing Windows tag/release is never touched. |
| Branch | `macos-<version>` (this line), with `main` as the Windows line. Keep the repository's `main` checkout untouched; work in a git worktree of the macOS branch. See [RELEASES.md](RELEASES.md) for the two-line release matrix. |
| CI | The two release lines are tested independently: `.github/workflows/ci.yml` for the Windows line (`main`) and `.github/workflows/ci-macos.yml` for this line (`macos-*`). The macOS workflow mirrors the Windows job layout and adds a `macos-toolchain` job on `macos-latest` that installs PyMuPDF and runs `tools/ci/check-macos-toolchain.mjs`: env probe → synthetic-paper extraction → renderer → the exact headless-Chrome argv used for the delivered PDF. |
| Release | `.github/workflows/release-macos.yml` runs on `v*-macos` tags, refuses any tag that is not `v` + `package.json` version + `-macos`, and only publishes after the same real macOS toolchain job passes. It attaches the tarball and its SHA-256 to a `(macOS)` release. The Windows line keeps its own tag/release (`v<version>`, `-windows.tgz`). |
| Local gate | `npm run ci` (workflow lint → hygiene → mocked suite → tarball audit → `ci:macos`); `npm run ci:macos` alone runs the real toolchain gate and skips with a notice off macOS. |

Updating this build when a new Windows version ships:

```bash
cd ../ToTranslateDSH-macos
git fetch origin
git merge origin/main          # keep the Windows behaviour; re-apply only macOS deltas
node tools/test_platform.mjs && npm run ci
git tag v<new-version>-macos && git push origin HEAD:macos-<new-version> --tags
```

The macOS deltas are confined to five files — `lib/env.js` (interpreter/browser detection), `lib/pipeline.js`
(candidate lists, `.app` expansion, first-run flags), `index.js` (startup environment check, source-path roots),
`python/render_paper.py` (fallback-PDF font selection) and the `tools/` gates — while the translation and
notes/graph/evidence modules stay byte-identical to the Windows release. See the report shipped next to the
release artifact for the measured parity between PyMuPDF builds.

## Troubleshooting

Linux hints below cover the retained detection code only; Linux is unverified and not a maintained
target in this release.

- **No Python found** — the Environment panel names every candidate it tried. On macOS install the
  Xcode Command Line Tools (`xcode-select --install`), a python.org build, or Homebrew
  (`brew install python@3.12`); the runtime shipped with DSH Desktop is probed automatically and can
  serve as the install base. On Windows install Python 3.10+ from python.org or
  `winget install -e --id Python.Python.3.12`. On Debian/Ubuntu: `sudo apt install python3 python3-venv`.
  Then press recheck.
- **macOS shows an “install Command Line Tools” dialog** — that is `/usr/bin/python3`, an Apple shim.
  The plugin skips it when the CLT are absent; install the CLT (or point `pythonPath` at another
  interpreter) and recheck. If a dialog already appeared, cancelling it is safe.
- **PyMuPDF install fails on macOS** — check the log lines of the failing step in the Environment
  panel: a corporate mirror or proxy is the usual cause (pick another mirror or set `pipMirror`). If
  the base interpreter lives inside an `.app` bundle, the panel already creates the venv with
  `--copies` and ad-hoc re-signs its private copy; a re-sign failure is logged and can be reported
  together with the interpreter path.
- **`python3 -m venv` fails** — Debian/Ubuntu need the `python3-venv` package; on some distributions
  the `ensurepip` package is separate.
- **No browser found** — install Chrome/Chromium/Edge/Brave, or set `chromePath` (or
  `DSH_CHROME_PATH`); on macOS the `.app` bundle path itself is accepted and expanded to
  `Contents/MacOS/<name>`. Linux containers need `--no-sandbox`, which the plugin already passes to
  the print call.
- **Missing CJK glyphs in the fallback PDF** — the Chromium-printed `translated.pdf` uses the system
  CJK fonts; the PyMuPDF fallback picks the first embeddable face from the platform font directories
  it reports in its warnings. Install Noto CJK (`fonts-noto-cjk` on Debian/Ubuntu) if the chosen
  face is missing, or point `--pdf-font` at a CJK file when running the renderer by hand.
- **A custom Python (conda/pyenv/Homebrew prefix) is not detected** — set `pythonPath` explicitly;
  the built-in candidate lists are common locations, not exhaustive.

---

## 平台支持（中文摘要）

本插件在本地运行：Python（含 PyMuPDF）负责提取与渲染，Chromium 内核浏览器负责打印最终 PDF，因此
平台支持取决于本机环境。支持状态按**证据层级**描述，不做“支持/不支持”的二元结论：

| 平台 | 状态 | 已验证内容 |
|---|---|---|
| Windows | **已验证** | 维护者机器上的完整链路：DSH host、`env_probe.py` 探测、PyMuPDF 提取、无头 Chrome 输出 PDF，以及完整 mocked 测试套件。 |
| macOS | **已验证（插件 1.12.0）** | 真实 DSH Desktop 宿主（macOS 27、arm64）：实时环境检测（本机 Python 3.9.6 + PyMuPDF 1.26.5、Google Chrome 156）、15 页 arXiv 论文的真实 PyMuPDF 提取、KaTeX 渲染、无头 Chrome 输出 `translated.pdf`，以及 `tools/test_pipeline.mjs` 端到端、完整 mocked 套件与 `tools/test_platform.mjs` 全部通过。 |
| Linux | **未验证，暂不列为维护目标** | 本版本未测试，当前不列为维护目标；平台探测代码与 CI 的 `ubuntu-latest` mocked 分支保留，但 CI 只证明分支逻辑，不代表真实运行。不声明 Linux 支持。 |

- 平台状态：Windows 已验证；macOS 已用真实 DSH 安装端到端验证（证据见上方 *macOS verification run*）；
  Linux 未验证且暂不列为维护目标（探测代码保留，但本文不声明 Linux 支持）。
- 没有内置解释器、也没有写死本机路径：每次启动都会重新做一次环境自检（`GET /paper-translator/api/env`），
  本次启动前装/卸的 Python、PyMuPDF 或浏览器会被立即发现；缺项在「环境」页一键安装，不会拖到翻译时才失败。
- 探测**优先选依赖已就绪的解释器**（最多探 5 个候选），第一个能运行的只作为安装私有环境的基底；私有 venv
  一旦存在就固定使用，改 `PATH`/新装 Python 不会改变已安装机器的运行时。这样避免“空壳解释器排在 PATH 前面
  导致悄悄换 PyMuPDF 版本”，进而改变行内公式的 span 边界。同一篇 15 页论文实测：PyMuPDF 1.26.5（Python
  3.9）与 1.28.2（Python 3.12）的块结构完全一致、5 个公式的 LaTeX 完全一致、162/170 个块的文本逐字节一致，
  8 处差异仅为行内公式边界（如 `\(N=6\)` 与 `\(N=\) 6`）。
- 运行需求：Python 3.8+（最低版本会被校验并给出可操作提示；推荐 3.10+）、PyMuPDF≥1.24（可在「环境」页
  一键安装缺失项）、Chromium 内核浏览器（可选；缺失时只输出 HTML/Markdown，不阻断其他功能）。
- 插件自建虚拟环境默认在 `<workspace>/.dsh-paper-translator/python-env`：Windows 内解释器为
  `Scripts\python.exe`，macOS/Linux 为 `bin/python`；pip 统一以 `<python> -m pip install` 调用。
- macOS 若基础解释器位于 `.app` 包内（例如 DSH Desktop 自带运行时）：该二进制带 hardened runtime 与
  应用签名，无法加载 pip 安装的扩展模块，因此面板会用 `--copies` 建环境并对**私有副本**做 ad-hoc 重签名
  （`codesign --force --sign -`）；只改动 `<workspace>/.dsh-paper-translator/python-env`，不修改已安装应用。
- 覆盖方式：配置项 `pythonPath` / `chromePath` / `pythonEnvDir` / `pipMirror`，浏览器环境变量
  `DSH_CHROME_PATH`（优先）与 `CHROME_PATH`。
- 常见安装位置（通用候选、非穷举）：Python —— Windows 的 `%LOCALAPPDATA%\Programs\Python\Python3*`、
  `%ProgramFiles%\Python\Python3*`、`C:\Python313…310`；macOS 的 DSH Desktop 自带运行时
  （`$DSH_PRIMARY_RUNTIME/dependencies/python/bin/python3`，干净 Mac 上唯一必然存在的解释器，因此优先探测）、
  Homebrew `/opt/homebrew/bin/python3`、`/usr/local/bin/python3`、`/usr/bin/python3`、
  `/opt/local/bin/python3`、Python.framework；Linux 的
  `/usr/bin/python3`、`/usr/local/bin/python3`、`/bin/python3` 及版本化路径。浏览器 —— Windows 的
  Chrome/Edge/Brave/Chromium 安装目录；macOS 的 `/Applications/*.app`（`Contents/MacOS/...`）与
  `$HOME/Applications`；Linux 的 `/usr/bin/google-chrome*`、`chromium*`、`microsoft-edge`、
  `brave-browser`、`/opt/google/chrome/chrome`、`/snap/bin/chromium`，最后再尝试 PATH 命令名。
- 排查：找不到 Python 时装 3.10+（macOS 可用 Xcode CLT、python.org 或 Homebrew；Windows 用 python.org 或
  `winget`；Debian/Ubuntu 建 venv 需 `python3-venv`）；macOS 弹出“安装 Command Line Tools”对话框说明命中了
  Apple 的 `/usr/bin/python3` 垫片——插件在未装 CLT 时会跳过它，装好 CLT 或指定 `pythonPath` 后重新检测即可；
  找不到浏览器时安装 Chrome/Chromium/Edge 或配置 `chromePath`（macOS 可直接填 `.app` 包路径，会自动展开到
  `Contents/MacOS/<名称>`）；CJK 方框问题：Chromium 打印的 `translated.pdf` 用系统字体，PyMuPDF 回退 PDF 会
  从平台字体目录里选第一个可嵌入字体（macOS 通常是 `Hiragino Sans GB.ttc`）。自检入口：插件页 →「环境」→
  重新检测，报告中的 `python.path`/`python.version`/`python.source`、`items` 里浏览器行的 `product`、
  `install.venvPython` 可直接贴进问题反馈。
