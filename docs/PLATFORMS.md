# Platform support / 平台支持

[Back to English README](../README.md) · [中文入口页](../README.zh-CN.md) · [Detailed reference](DETAIL.md) · [Environment](ENVIRONMENT.md) · [Release process](RELEASES.md) · [macOS setup](MACOS.md)

This plugin runs locally: Python (with PyMuPDF) extracts and renders the paper, and a
Chromium-family browser prints the final PDF. Platform support therefore depends on what the
machine provides, and it is described here in **evidence layers** instead of a binary
supported/unsupported label. This page describes release **1.14.0**.

## Support matrix

| Platform | Status | What is verified | Notes |
|---|---|---|---|
| Windows | **Verified** | Full pipeline on the maintainer's machine: DSH host, `python/env_probe.py` detection, PyMuPDF extraction, headless-Chrome PDF print, and the full mocked suite. | The reference platform. |
| macOS | **Verified (macOS release line)** | Real DSH Desktop installation on macOS 27 (arm64): live environment detection, PyMuPDF extraction, headless-Chrome PDF, a full paper translated end-to-end, the real notes/随笔 + file-memory flows, and the mocked suite + platform assertions on the same machine. The `macos-<version>` line also runs a real `macos-toolchain` job (PyMuPDF + headless Chrome) in CI. | Setup, validation and sync routine: [MACOS.md](MACOS.md). Evidence for the 1.12.0 line is recorded below; the line tracks the current Windows version. |
| Linux | **Unverified, not maintained** | Not tested in this release and currently not a maintenance target. The platform detection code and the mocked `ubuntu-latest` CI branch are retained. | The CI job proves branches only, not a real run. No Linux support is claimed. |

The CI matrix proves platform branches and mocked behaviour only — it does not start DSH and does
not run PyMuPDF or Chrome. It is not end-to-end evidence, and no platform is promoted by CI alone.
The Linux detection candidates below are kept so the existing code paths keep working; they are not
a support statement for this release.

## Runtime requirements

| Requirement | Detail |
|---|---|
| Python | 3.8+ (3.10+ recommended). The plugin does not bundle an interpreter. |
| PyMuPDF | `PyMuPDF>=1.24,<2` (`import fitz`). The **Environment** tab can install it into the plugin's private virtual environment. |
| Chromium-family browser | Chrome / Edge / Chromium / Brave. Optional: without one, only HTML and Markdown are produced and the PDF step is skipped (degraded, never blocking). |
| Fonts (optional) | If PDF output shows missing-glyph boxes, install Noto CJK or the system CJK fonts for your distribution. |

The private virtual environment lives at `<workspace>/.dsh-paper-translator/python-env` by default
and can be changed (`pythonEnvDir`) or replaced by an already-installed interpreter. Inside that
environment the interpreter path is `Scripts\python.exe` on Windows and `bin/python` on
macOS/Linux; pip is always invoked as `<python> -m pip install …`, so the POSIX layout works
unchanged.

## Workspace and source files

The plugin workspace is the only source root on every platform. A source PDF passed to a
translation job (absolute or workspace-relative) must resolve **inside** the plugin workspace —
`workspaceDir` when configured, otherwise the Host working directory — and must be a `.pdf` within
`maxUploadBytes`; anything outside is rejected. The macOS line uses the same rule: its earlier
session-working-directory source fallback was removed, so a Mac accepts exactly what a Windows Host
accepts. Note that an empty `workspaceDir` still means “detect the workspace” (session working
directory or process cwd); it does not add a second readable root.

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
- macOS: `/opt/homebrew/bin/python3` (Apple Silicon Homebrew), `/usr/local/bin/python3` (Intel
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
`python3`, `python` on macOS/Linux) → the common locations above.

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
2. **CI runners (macOS/Linux) — mocked layer** — unit tests, static checks and the mocked suite run
   on `macos-latest` / `ubuntu-latest`. This proves the platform code paths, not a real run.
3. **Real macOS runtime — pending user verification** — a real DSH installation with the plugin, the
   Environment panel, PyMuPDF parsing and a headless-Chrome PDF has not been exercised yet; PDF
   typography (fonts, line breaks, Chrome version differences) is unverified. **Linux real runtime —
   unverified and not a maintained target** — its detection code is retained, but this release does
   not maintain Linux and makes no Linux support claim.

To configure a Mac for the macOS release line (CLT, Python/PyMuPDF, Chrome, git worktree, local
install, environment self-check and the test commands), follow [MACOS.md](MACOS.md). A report with
the following is enough to promote the platform to a stronger evidence layer:

1. Output of `node tools/test_platform.mjs` and `PT_REQUIRE_ALL_TESTS=1 node tools/run-tests.mjs`.
2. DSH version + plugin version, and the `platform` / `arch` fields from `GET /paper-translator/api/health`.
3. The Environment panel report (or the JSON above): Python path/version, `install.venvPython`,
   and the detected Chromium `product`.
4. One extract → render → PDF run on a **non-private** PDF, with the generated `translated.pdf`
   (or the failure log) attached.

## Troubleshooting

The Linux commands below are troubleshooting hints for the retained detection code only; Linux is
unverified and not a maintained target in this release.

- **No Python found** — install Python 3.10+ (on macOS with Homebrew:
  `brew install python@3.12`; or install the Xcode Command Line Tools; on Debian/Ubuntu:
  `sudo apt install python3 python3-venv`), then press recheck.
- **`python3 -m venv` fails** — Debian/Ubuntu need the `python3-venv` package; on some distributions
  the `ensurepip` package is separate.
- **No browser found** — install Chrome/Chromium/Edge/Brave, or set `chromePath` (or
  `DSH_CHROME_PATH`). Linux containers need `--no-sandbox`, which the plugin already passes to the
  print call.
- **Missing CJK glyphs in the PDF** — install Noto CJK (for example `fonts-noto-cjk` on Debian/
  Ubuntu) or the system CJK fonts; the renderer's font fallback looks at the platform font
  directories.
- **A custom Python (conda/pyenv/Homebrew prefix) is not detected** — set `pythonPath` explicitly;
  the built-in candidate lists are common locations, not exhaustive.

---

## 平台支持（中文摘要）

本插件在本地运行：Python（含 PyMuPDF）负责提取与渲染，Chromium 内核浏览器负责打印最终 PDF，因此
平台支持取决于本机环境。支持状态按**证据层级**描述，不做“支持/不支持”的二元结论：

| 平台 | 状态 | 已验证内容 |
|---|---|---|
| Windows | **已验证** | 维护者机器上的完整链路：DSH host、`env_probe.py` 探测、PyMuPDF 提取、无头 Chrome 输出 PDF，以及完整 mocked 测试套件。 |
| macOS | **已验证（macOS 版本线）** | macOS 27（arm64）上的真实 DSH Desktop：实时环境探测、PyMuPDF 提取、无头 Chrome 输出 PDF、完整论文端到端翻译、真实随笔 + 文件记忆流程，以及同一台机器上的 mocked 套件与平台断言；`macos-<版本>` 线的 CI 还包含真实 `macos-toolchain` job。 | 配置、验证与同步流程见 [MACOS.md](MACOS.md)；1.12.0 线的证据记录在下方，该线跟随当前 Windows 版本。 |
| Linux | **未验证，暂不列为维护目标** | 本版本未测试，当前不列为维护目标；平台探测代码与 CI 的 `ubuntu-latest` mocked 分支保留，但 CI 只证明分支逻辑，不代表真实运行。不声明 Linux 支持。 |

- 平台状态：Windows 已验证；macOS 等待用户真实验证；Linux 未验证且暂不列为维护目标（探测代码保留，
  但本文不声明 Linux 支持）。
- 运行需求：Python 3.8+（推荐 3.10+）、PyMuPDF≥1.24（可在「环境」页一键安装缺失项）、Chromium 内核
  浏览器（可选；缺失时只输出 HTML/Markdown，不阻断其他功能）。
- **工作区与源文件**：所有平台都只允许插件工作区作为源根。传给翻译任务的源 PDF（绝对路径或工作区相对
  路径）必须解析到工作区内——`workspaceDir` 已配置时以它为准，否则使用宿主工作目录——且必须是
  `maxUploadBytes` 以内的 `.pdf`，工作区外一律拒绝。macOS 线执行同样的规则：早先的“会话工作目录作为源
  目录”回退已移除，Mac 接受的范围与 Windows 宿主一致。`workspaceDir` 为空只表示“探测工作区”（会话工作
  目录或进程 cwd），不会额外增加可读源根。
- 插件自建虚拟环境默认在 `<workspace>/.dsh-paper-translator/python-env`：Windows 内解释器为
  `Scripts\python.exe`，macOS/Linux 为 `bin/python`；pip 统一以 `<python> -m pip install` 调用。
- 覆盖方式：配置项 `pythonPath` / `chromePath` / `pythonEnvDir` / `pipMirror`，浏览器环境变量
  `DSH_CHROME_PATH`（优先）与 `CHROME_PATH`。
- 常见安装位置（通用候选、非穷举）：Python —— Windows 的 `%LOCALAPPDATA%\Programs\Python\Python3*`、
  `%ProgramFiles%\Python\Python3*`、`C:\Python313…310`；macOS 的 Homebrew `/opt/homebrew/bin/python3`、
  `/usr/local/bin/python3`、`/usr/bin/python3`、`/opt/local/bin/python3`、Python.framework；Linux 的
  `/usr/bin/python3`、`/usr/local/bin/python3`、`/bin/python3` 及版本化路径。浏览器 —— Windows 的
  Chrome/Edge/Brave/Chromium 安装目录；macOS 的 `/Applications/*.app`（`Contents/MacOS/...`）与
  `$HOME/Applications`；Linux 的 `/usr/bin/google-chrome*`、`chromium*`、`microsoft-edge`、
  `brave-browser`、`/opt/google/chrome/chrome`、`/snap/bin/chromium`，最后再尝试 PATH 命令名。
- 排查：找不到 Python 时装 3.10+（macOS 用 Homebrew 或 Xcode CLT；Debian/Ubuntu 建 venv 需
  `python3-venv`）；找不到浏览器时安装 Chrome/Chromium/Edge 或配置 `chromePath`；PDF 出现 CJK 方框时
  安装 Noto CJK。自检入口：插件页 →「环境」→ 重新检测，报告中的 `python.path`/`python.version`/
  `python.source`、`items` 里浏览器行的 `product`、`install.venvPython` 可直接贴进问题反馈。
- macOS 端的完整配置步骤（CLT、解释器、PyMuPDF、Chrome、worktree、本地安装、环境自检与测试命令）见
  [MACOS.md](MACOS.md)；两条版本线与发布流程见 [RELEASES.md](RELEASES.md)。
