# macOS configuration and validation manual / macOS 配置与联调手册

[Back to English README](../README.md) · [中文入口页](../README.zh-CN.md) · [Releases](RELEASES.md) · [Development](DEVELOPMENT.md) · [Platforms](PLATFORMS.md) · [Environment](ENVIRONMENT.md)

This manual is for the **macOS release line** that tracks the current Windows version **1.14.1**
(`macos-1.14.1`, tag `v1.14.1-macos`, asset `dsh-paper-translator-1.14.1-macos.tgz`; the line is
created by syncing `main` as described in [section 7](#7-syncing-with-main-and-releasing)). It covers
a fresh Mac, the git worktree, installing and linking the plugin, the environment self-check, the test
commands, a manual end-to-end check, the macOS-specific failures and the sync/release routine. The
Windows line lives on `main`, is released automatically by
[`release-windows.yml`](../.github/workflows/release-windows.yml), and is never modified from here;
the two lines and their release invariants are described in [RELEASES.md](RELEASES.md).

## 1. Prerequisites

| Item | Requirement | Check |
|---|---|---|
| macOS | 13 Ventura or later (the runtime code targets recent macOS; Apple Silicon and Intel both work) | `sw_vers` |
| DSH Desktop | DeepSeek Harness Desktop with a working profile | open the app, or `dsh --version` |
| Xcode Command Line Tools | `xcode-select --install`; provides `git` and the CLT Python | `xcode-select -p` |
| Git | Shipped with the CLT | `git --version` |
| Node.js | 20, 22 or 24 (CI runs all three; 22 is the release runner) | `node -v` |
| Python | 3.9+ (the plugin accepts 3.8+ and recommends 3.10+; the CLT Python 3.9 works) | `python3 -V` |
| PyMuPDF | `PyMuPDF>=1.24,<2`; the plugin's **Environment** tab installs it, or `python3 -m pip install 'PyMuPDF>=1.24,<2'` | `python3 -c "import fitz; print(fitz.__doc__)"` |
| Chromium-family browser | Google Chrome / Chromium / Microsoft Edge / Brave in `/Applications` (or under `~/Applications`) | `ls -d "/Applications/Google Chrome.app"` |
| pnpm | Optional. DSH Desktop uses its own bundled package manager for plugin installs; a system pnpm is only relevant if you script profile changes yourself | `pnpm -v` |

You do **not** need to install a Python interpreter for the plugin to start: a clean Mac always has
the one shipped with DSH Desktop, and the plugin probes it live. You do need a browser if you want the
final PDF (without one only HTML and Markdown are produced).

## 2. Get the code in a worktree

Keep the Windows checkout on `main` untouched; work on the macOS line in a separate worktree:

```bash
cd <parent-of-the-repository>
git fetch origin --tags
git worktree add ../ToTranslateDSH-macos macos-1.12.0   # current macOS line; create the next line below
cd ../ToTranslateDSH-macos
git switch -c macos-1.14.1                             # sync target for the current Windows version
git merge origin/main
git status          # clean worktree on the new macOS line
```

- For a new version line, create the branch from the previous line and merge `main` (see
  [RELEASES.md](RELEASES.md)): `git switch -c macos-<new-version>`.
- Worktrees share the repository: tags and branches created here are visible from the Windows
  checkout, and vice versa. Do not copy files between the two checkouts by hand.
- The macOS line only differs in `lib/env.js`, `lib/pipeline.js`, `index.js` (startup environment
  check), `python/render_paper.py` (fallback-PDF fonts) and its tests/workflows/docs. Everything else
  must stay identical to `main`; check that before committing.

## 3. Install / link the plugin

Two local installation modes are supported from the DSH GUI and the CLI:

- **Tarball** (closest to what users download): `npm pack` in the worktree produces
  `page996-dsh-paper-translator-<version>.tgz`; install that file from the DSH **Plugins** page's
  local-path install, or from the CLI:

  ```bash
  dsh plugin --profile <name> add <path-to-tgz>
  ```

- **Linked working tree** (best while developing the macOS line): pick the worktree directory in the
  same local-path install so edits are picked up on reload. Reload the plugin (or restart DSH) after a
  change; the browser assets carry a version string, so a hard reload may be needed.

After installing, open the plugin page → **Environment** tab → *Recheck*. The report is also
available as `GET /paper-translator/api/env`. What to look at:

| Field | What it tells you |
|---|---|
| `platform` / `arch` | Should be `darwin` / `arm64` or `x64` — the host is running the Apple build |
| `python.path`, `python.version`, `python.source` | Which interpreter was picked and how (`PATH`, `dsh-runtime`, `common`, configured) |
| `install.venvPython` | The private interpreter, `<workspace>/.dsh-paper-translator/python-env/bin/python` |
| `items` → `chromium` | `product` and `path` of the detected browser |
| `blocking` / `degraded` / `needsInstall` | What is missing; blocking items are installed from this panel |

### How `DSH_PRIMARY_RUNTIME` is used

`DSH_PRIMARY_RUNTIME` is an environment variable exported by the DSH Desktop host. It points at the
runtime directory that ships with the application, which contains a Python interpreter at
`$DSH_PRIMARY_RUNTIME/dependencies/python/bin/python3`. The plugin probes that interpreter **live**
(it also tries Electron's resources path as a fallback), because it is the one interpreter a clean Mac
is guaranteed to have; a plain Node host does not export the variable, and discovery simply falls back
to the machine's own interpreters.

Do not hardcode the variable in shell profiles: it is set by the host for the plugin process. Set
`pythonPath` in the plugin configuration only when you deliberately want to override discovery (for
example a specific Homebrew or pyenv interpreter). The same rule applies to the browser: `chromePath`
(or `DSH_CHROME_PATH` / `CHROME_PATH`) wins over detection.

## 4. Run the tests

From the macOS worktree:

```bash
npm test                      # offline mocked suite (Node only)
node tools/test_platform.mjs  # interpreter/browser candidate logic, venv layout, headless-Chrome argv
npm run ci                    # workflows lint -> hygiene -> mocked suite -> tarball audit
```

The macOS line additionally defines the real toolchain gate:

```bash
npm run ci:macos              # node tools/ci/check-macos-toolchain.mjs
npm run ci                    # on the macOS line this *includes* ci:macos
```

`check-macos-toolchain.mjs` installs nothing by itself: it exercises the plugin's own environment
probe, extracts and renders a synthetic paper with the local PyMuPDF, and runs the exact headless
Chrome argv used for the delivered PDF. Requirements: a working `python3` with PyMuPDF importable,
and a detected browser. If the script is not present in an older checkout of the line, run
`node tools/test_platform.mjs` and the mocked suite, and use the Environment panel for the real
probe.

The release runner runs the same gate on `macos-latest` after installing PyMuPDF, so a change that
passes locally but fails there is almost always a path or permission difference — check the
Environment report first.

### Headless Chrome on a fresh Mac

- The first headless run initialises a throw-away profile; the plugin passes `--user-data-dir`, so no
  Chrome profile or login is needed. Nothing is written into your Chrome profile.
- A quick manual smoke test (from the terminal) is:

  ```bash
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    --headless --disable-gpu --no-first-run \
    --user-data-dir=/tmp/pt-chrome-smoke --dump-dom about:blank >/dev/null && echo "chrome headless OK"
  ```

- `chromePath` also accepts the `.app` bundle itself (`/Applications/Google Chrome.app`); the plugin
  expands it to `Contents/MacOS/<name>`. Both forms are valid.
- If a corporate/MDM policy blocks browser execution outside the app bundle, install Chromium or
  Microsoft Edge and point `chromePath` at it.

## 5. Manual end-to-end check

1. Start DSH Desktop (or `dsh web` with the desktop runtime) and open the paper translator console.
2. **Environment** tab → *Recheck*: no blocking item; install PyMuPDF if it is missing.
3. **Models** tab → choose the translation model (leave the fields empty to follow the DSH default
   route) and leave the budgets at “unlimited” for a first run.
4. **Library** → upload a one-page PDF (a public or synthetic paper, not a private document) → open
   it in the reader → choose the target language → start the translation.
5. Watch **Jobs & queue**; when it finishes, open the bilingual result in the console reader or the
   workbench window. A PDF is produced only when a browser was detected; otherwise HTML/Markdown is
   still produced.
6. Notes: open the notes panel, create a node, send one turn and upload one attachment. This exercises
   the host routes and the graph sync on macOS.
7. **File memory** (1.14.1): with a note selected, use the *File memory* section above the composer to
   upload a small text file and a binary (for example a one-page PDF). The panel must show both
   entries with an `n / 100` count; the text chip opens a preview and the binary chip shows the “use the
   file tools” hint. Send one turn, then confirm the graph node's workScene lists both names as
   `kind:'file-memory'` artifacts. Create a child note and confirm its file-memory list and workScene
   contain the inherited entries; remove one entry from the child and verify the parent keeps it.
   `GET /paper-translator/api/health` must report `notesApi.fileMemory:true`,
   `notesApi.fileMemoryLimit:100` and a `fileMemoryApi` descriptor.
8. Record the evidence (Environment report, job log, the produced files) when reporting a problem;
   see [PLATFORMS.md](PLATFORMS.md) for the evidence layers.

## 6. macOS-specific issues

- **A dialog offering to install the Command Line Tools appears.** That is Apple's `/usr/bin/python3`
  shim. The plugin deliberately skips the shim when the CLT are absent (the real CLT interpreter is
  `/Library/Developer/CommandLineTools/usr/bin/python3`) so a background check never pops the dialog.
  Install the CLT with `xcode-select --install`, or point `pythonPath` at another interpreter; a dialog
  that already appeared can be cancelled safely.
- **PyMuPDF install fails from an `.app`-bundled interpreter.** An interpreter inside an `.app` bundle
  is signed with the app's Team ID under the hardened runtime and refuses to load pip wheels. The panel
  handles this by creating the private virtual environment with `--copies` and ad-hoc re-signing the
  private copy (`codesign --force --sign -`). Only
  `<workspace>/.dsh-paper-translator/python-env` is touched; the installed application is never
  modified. If the re-sign step fails, the log shows the interpreter path — using a Homebrew or
  python.org interpreter (and rechecking) is the usual workaround.
- **Signing / hardened-runtime errors in the log.** Same cause as above; the fix is to use a
  relocatable interpreter (Homebrew, python.org, CLT) instead of the app-bundled one, or let the panel
  re-sign its private copy. Never `codesign` the installed DSH.app itself.
- **CJK glyph boxes in the PDF.** The Chromium-printed PDF uses the macOS system CJK fonts
  (`Songti SC` / `PingFang SC` / `Hiragino Sans GB`). The PyMuPDF fallback PDF embeds Noto Serif SC
  when present, otherwise the first embeddable system face (`Hiragino Sans GB.ttc` /
  `Arial Unicode.ttf`), and warns when none is embeddable. Install Noto Serif/Sans CJK (for example a
  Noto CJK font from Google Fonts or the matching Homebrew cask, searched with
  `brew search noto`) and retry.
- **TCC / permission failures.** macOS protects Desktop, Documents, Downloads and removable volumes.
  If the plugin workspace (or the PDF you upload) lives in one of those folders and DSH was denied
  access, translation/extraction fails with a permission error. Grant DSH Files-and-Folders access
  (System Settings → Privacy & Security), or move the plugin workspace to a directory the app can
  read. The repository worktree itself only needs normal user read/write access.
- **Quarantined download.** A `.tgz` downloaded through a browser can carry the quarantine flag. If
  installation or first use is blocked, remove it from the copy you downloaded:
  `xattr -d com.apple.quarantine <file>`, or install with the CLI which does not quarantine.
- **The GUI does not see a terminal-installed interpreter.** Apps launched from the Dock do not
  inherit your shell `PATH` (nvm/pyenv/asdf shims). Either set `pythonPath`/`chromePath` explicitly in
  the plugin configuration, or launch DSH from the terminal (`dsh web`) while developing. The
  Desktop runtime and `/Applications` browser bundles are detected without a shell `PATH`.
- **Rosetta / architecture mismatch.** On Apple Silicon, an `x86_64` Python or Chrome under Rosetta
  can run but is slower and may pick different PyMuPDF wheels. Prefer arm64 builds; the Environment
  report's `arch` must match the platform you intend to validate.

## 7. Syncing with `main` and releasing

The Windows release comes first and is automatic: after `main` is bumped to `1.14.1` and tag
`v1.14.1` is pushed, `release-windows.yml` builds and attaches
`dsh-paper-translator-1.14.1-windows.tgz`. Wait for that workflow to finish (Actions →
*Release Windows*, or `gh run list --workflow release-windows.yml`) before syncing, so the macOS line
adopts the exact released version. To sync regularly during development, run the merge block alone:

```bash
cd ../ToTranslateDSH-macos
git fetch origin --tags
git merge origin/main
# resolve conflicts: keep the Windows behaviour, re-apply only the macOS deltas
# (lib/env.js, lib/pipeline.js, index.js startup check, python/render_paper.py)
node tools/test_platform.mjs && npm run ci
git push origin HEAD:macos-<version>
```

For the new version, create `macos-1.14.1` from the previous macOS line, merge `origin/main`,
keep only the macOS runtime deltas (including the workspace-only source rule), and run the full gate
before tagging. `npm test` already includes the file-memory and workbench-memory tests; the
manual file-memory check is in [section 5](#5-manual-end-to-end-check):

```bash
cd ../ToTranslateDSH-macos
git fetch origin --tags
git switch -c macos-1.14.1          # from the previous macos-<old-version> branch
git merge origin/main
node tools/test_platform.mjs
node tools/test_file_memory.mjs     # storage layer: overwrite/limit/preview/inherit/detach
PT_REQUIRE_ALL_TESTS=1 node tools/run-tests.mjs
npm run ci                          # workflows -> hygiene -> mocked suite -> tarball audit
npm run ci:macos                    # real PyMuPDF + headless-Chrome gate
git push -u origin macos-1.14.1
git tag -a v1.14.1-macos -m "dsh-paper-translator 1.14.1 (macOS)"
git push origin v1.14.1-macos
```

`release-macos.yml` re-runs the real macOS toolchain job, builds
`dsh-paper-translator-1.14.1-macos.tgz` + `.sha256` and attaches them to the `(macOS)` release; the
Windows release of the same version is untouched. After it finishes, confirm the `(macOS)` release
carries the same version, record the new SHA-256 and keep the tag immutable. See
[RELEASES.md](RELEASES.md) for the invariants, the macOS-only fix rule and the rollback procedure.

## macOS 配置与联调（中文摘要）

本手册针对跟踪当前 Windows 版本 **1.14.1** 的 macOS 版本线（`macos-1.14.1`，tag
`v1.14.1-macos`，资产 `dsh-paper-translator-1.14.1-macos.tgz`；该线通过同步 `main` 创建，见第 7 节）。
Windows 线在 `main`，由 `release-windows.yml` 自动发布，不要从 macOS worktree 修改它。

- **前提**：macOS 13+；DSH Desktop；Xcode CLT（`xcode-select --install`）；Node 20/22/24；Python 3.9+
  （插件要求 3.8+、推荐 3.10+）；PyMuPDF≥1.24（可在「环境」页一键安装）；Chrome/Chromium/Edge/Brave
  任一在 `/Applications`；pnpm 可选（DSH 自带包管理器）。
- **`DSH_PRIMARY_RUNTIME`**：DSH Desktop 宿主导出的环境变量，指向应用自带运行时目录；插件会探测
  `$DSH_PRIMARY_RUNTIME/dependencies/python/bin/python3`（还有 Electron resources 路径兜底），因为干净
  Mac 上一定有这个解释器。不要把它写死到 shell 配置里；需要覆盖探测时用插件配置 `pythonPath`。浏览器同理
  用 `chromePath` / `DSH_CHROME_PATH`。
- **代码与 worktree**：`git fetch origin --tags && git worktree add ../ToTranslateDSH-macos
  macos-1.14.1`；
  新版本线 `git switch -c macos-<新版本>`；Windows checkout 保持 `main` 不动。macOS 差异只允许出现在
  `lib/env.js`、`lib/pipeline.js`、`index.js`（启动环境检查）、`python/render_paper.py`（回退 PDF 字体）
  以及 macOS 测试/工作流/文档中。
- **安装/链接**：DSH 插件页“本地路径安装”可安装 `npm pack` 出的 tarball，或直接链接 worktree 目录
  （开发时改完 reload 即可）；CLI：`dsh plugin --profile <name> add <路径>`。
- **环境自检**：插件页 →「环境」→ 重新检测；查看 `platform`/`arch`、`python.path`/`version`/`source`、
  `install.venvPython`、`items` 中 `chromium` 的 `product`/`path`、`blocking`/`degraded`/`needsInstall`。
  也可读 `GET /paper-translator/api/env`。
- **测试**：`npm test`（离线 mocked）、`node tools/test_platform.mjs`、macOS 线 `npm run ci`（含
  `npm run ci:macos` = 真实工具链门禁 `node tools/ci/check-macos-toolchain.mjs`）。真实门禁需要可用的
  `python3`（已装 PyMuPDF）与能探测到的浏览器；无头 Chrome 首次运行用临时用户目录，不需要登录 Chrome；
  可用 `--headless --dump-dom about:blank` 做冒烟。
- **本地联调**：启动 DSH →「环境」重新检测并安装缺失项 →「模型」选择翻译模型 → 素材库上传一页非私密
  PDF → 选目标语言开始翻译 → 任务页跟踪 → 阅读器查看对照结果 → 随笔建节点、发一轮并上传一个附件。
- **文件记忆验证（1.14.1）**：在随笔面板的「文件记忆」区上传一个文本文件和一个二进制（如单页 PDF）；
  面板计数显示 `n / 100`，文本 chip 可打开预览、二进制 chip 提示用文件工具读取；发送一回合后确认图节点
  workScene 出现两个 `kind:'file-memory'` 产物；新建子节点确认其文件记忆列表与 workScene 含继承条目；
  从子节点移除一条后父节点仍保留。`GET /paper-translator/api/health` 应报告
  `notesApi.fileMemory:true`、`notesApi.fileMemoryLimit:100` 与 `fileMemoryApi` 描述。
- **常见问题**：CLT 垫片弹窗（插件在未装 CLT 时跳过 `/usr/bin/python3`，装 CLT 或指定 `pythonPath` 后
  重检）；`.app` 解释器加载 pip wheel 失败（面板用 `--copies` 建 venv 并对私有副本 `codesign --force
  --sign -`，只改私有环境，不改 DSH.app）；签名/硬化运行时错误（改用 Homebrew/python.org/CLT 解释器，
  不要给 DSH.app 签名）；CJK 方框（装 Noto CJK；Chromium 用系统字体，PyMuPDF 回退 PDF 会嵌
  `Hiragino Sans GB.ttc` 等可嵌入字体）；TCC 权限（要把工作区或 PDF 放在受保护目录时，给 DSH 文件访问
  权限，或把工作区移到可读目录）；下载隔离标记（`xattr -d com.apple.quarantine <文件>`）；Dock 启动不继承
  shell `PATH`（显式配置路径或从终端启动）；Rosetta/架构不匹配（优先 arm64）。
- **同步与发布**：Windows 先自动发布——`main` 升版并推送 tag `v1.14.1` 后 `release-windows.yml` 构建
  `dsh-paper-translator-1.14.1-windows.tgz`；等该工作流完成后，在 macOS worktree 中
  `git fetch origin --tags` → `git switch -c macos-1.14.1`（从上一版 macOS 线）→
  `git merge origin/main` → 只保留 macOS 差异 → `node tools/test_platform.mjs`、
  `node tools/test_file_memory.mjs`、`npm run ci`、`npm run ci:macos` → 推分支 → 打并推
  `v1.14.1-macos`，由 `release-macos.yml` 在真实 macOS 工具链 job 通过后构建并上传资产；完成后核对
  `(macOS)` release 版本与 SHA-256。细节与回滚规则见 [RELEASES.md](RELEASES.md)。
