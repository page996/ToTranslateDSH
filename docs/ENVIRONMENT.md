# Environment self-check / 环境自检

This document describes how plugin **1.14.1** checks and prepares its runtime environment. The
Chinese version comes first, followed by the English version. Platform support and its evidence
layers are described in [`PLATFORMS.md`](PLATFORMS.md).

## 环境自检（中文）

插件不再内置任何与本机相关的路径。`pythonPath`、`chromePath`、`workspaceDir` 默认都是空字符串，由
插件在运行时自动探测；只有需要覆盖探测结果时才填写具体值。解析出的插件工作区同时是**唯一**的源文件根
目录：源 PDF 必须位于工作区内，工作区外的路径会被拒绝（`workspaceDir` 为空仍表示“探测工作区”，不会额外
增加可读源目录）。

平台支持现状：Windows 已验证；macOS 等待用户用真实 DSH 验证；Linux 未验证且暂不列为维护目标（环境
探测代码保留，但本版本不声明 Linux 支持）。详见 [`PLATFORMS.md`](PLATFORMS.md)。macOS 端的完整配置
步骤（CLT、解释器、PyMuPDF、Chrome、worktree、本地安装与自检）见 [`MACOS.md`](MACOS.md)，两条版本线
与发布流程见 [`RELEASES.md`](RELEASES.md)。

### 检查时机与依赖清单

每次开始翻译之前，插件都会先检查下面这些依赖：

| 依赖 | 要求 | 缺失时的结果 |
| --- | --- | --- |
| Python 解释器 | Python 3.8 及以上（推荐 3.10+） | 阻断：无法开始翻译 |
| PyMuPDF（`import fitz`） | 1.24 及以上 | 阻断：可在插件 Web UI 中安装 |
| Chromium 系浏览器（Chrome / Edge / Chromium / Brave） | 用于无头 LaTeX HTML→PDF 打印 | 降级：仍产出 HTML 与 Markdown，跳过 PDF |

其中 PyMuPDF 由插件 Web UI 直接安装；浏览器只影响最终 PDF，缺失时其余产物照常生成。

### 安装目标与虚拟环境

默认情况下，插件在工作区内创建私有虚拟环境：

```
<workspace>/.dsh-paper-translator/python-env
```

虚拟环境内的解释器路径随平台不同：

| 平台 | venv 内解释器 |
| --- | --- |
| Windows | `Scripts\python.exe` |
| macOS / Linux | `bin/python` |

pip 始终以 `<python> -m pip install …` 的形式调用（不是直接调用 `Scripts\pip.exe`），因此
macOS/Linux 的 `bin/python` 可以直接使用。用户也可以改用已有的 Python 解释器（即“使用我已安装的
Python”），或指定一个自定义目录作为安装目标。安装时只安装缺失的包；已经满足的依赖不会被重复安装。

**macOS 签名说明**：若基础解释器位于某个 `.app` 包内（例如 DSH Desktop 自带运行时），该二进制带
hardened runtime 与应用 Team ID 签名，加载 pip 安装的扩展模块（PyMuPDF 的 `.so`）时会报 “different
Team IDs” 而失败。此时插件会用 `--copies` 创建虚拟环境，并对**私有副本**执行
`codesign --force --sign -` 做 ad-hoc 重签名；只改动私有 venv，不修改已安装的应用。重签名失败会写进
安装日志，并给出解释器路径便于排查。

### Python 解释器探测顺序

1. 配置项 `pythonPath`（显式指定时优先）。
2. `PATH` 中的命令：Windows 为 `py`、`python`；macOS/Linux 为 `python3`、`python`。
3. DSH Desktop 自带运行时（实时探测 `DSH_PRIMARY_RUNTIME` / Electron 的 resources 路径，
   即 `<runtime>/dependencies/python/bin/python3`）：干净 Mac 上唯一必然存在的解释器，
   因此排在固定安装位置之前。
4. 各平台常见安装位置（通用候选，不是穷举）：
   - **Windows**：`%LOCALAPPDATA%\Programs\Python\Python3*`、`%ProgramFiles%\Python\Python3*`
     （版本号倒序），以及 `C:\Python313` … `C:\Python310`。
   - **macOS**：`/opt/homebrew/bin/python3`（Apple Silicon Homebrew）、`/usr/local/bin/python3`
     （Intel Homebrew / python.org）、`/usr/bin/python3`（Xcode Command Line Tools）、
     `/opt/local/bin/python3`（MacPorts）、
     `/Library/Frameworks/Python.framework/Versions/3.13|3.12|3.11/bin/python3`。
   - **Linux**：`/usr/bin/python3`、`/usr/local/bin/python3`、`/bin/python3`，以及版本化的
     `/usr/bin/python3.13|3.12|3.11|3.10`。
5. 最后回退到插件自建的虚拟环境。

**探测会优先选择“依赖已就绪”的解释器。** 用哪个解释器决定用哪个 PyMuPDF 版本解析 PDF，而版本变化
会改变行内公式的 span 边界，因此插件不会因为某个空壳解释器恰好排在 `PATH` 前面就悄悄换掉一台本来能用的
机器：最多探测 5 个候选，取第一个“必需模块可导入”的解释器；第一个能运行的解释器只作为安装流程创建私有
环境的基底。私有环境 `<workspace>/.dsh-paper-translator/python-env` 一旦存在就在每次运行时优先使用，
之后再改 `PATH` 或新装 Python 都不会改变已安装机器的解释器。

macOS 上若未安装 Command Line Tools，`/usr/bin/python3` 是 Apple 的垫片（运行会弹出安装对话框），
插件会跳过它继续探测可用解释器；最低版本 3.8 会被校验，过旧版本直接判定为缺项并给出可操作提示。

### Chromium 浏览器探测顺序

1. 配置项 `chromePath`。
2. 环境变量 `DSH_CHROME_PATH`（优先）与 `CHROME_PATH`。
3. 各平台常见安装位置（通用候选，不是穷举）：
   - **Windows**：`C:\Program Files\Google\Chrome\Application\chrome.exe`、
     `C:\Program Files (x86)\...`、`%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`，同结构的
     Microsoft Edge，`C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`、
     `C:\Program Files\Chromium\Application\chrome.exe`。
   - **macOS**：`/Applications/Google Chrome.app`、`/Applications/Microsoft Edge.app`、
     `/Applications/Chromium.app`、`/Applications/Brave Browser.app`（可执行文件在
     `Contents/MacOS/<name>`），以及 `$HOME/Applications` 下的同名 app。
   - **Linux**：`/usr/bin/google-chrome`、`/usr/bin/google-chrome-stable`、`/usr/bin/chromium`、
     `/usr/bin/chromium-browser`、`/usr/bin/microsoft-edge`、`/usr/bin/brave-browser`、
     `/opt/google/chrome/chrome`、`/snap/bin/chromium`。
4. 最后在 `PATH` 中依次尝试：`google-chrome`、`google-chrome-stable`、`chromium`、
   `chromium-browser`、`chrome`、`msedge`、`microsoft-edge`、`brave-browser`。

### 自检输出字段

`python/env_probe.py` 在选定的解释器上输出一个 JSON，主要字段为：

- `python`：`executable`、`version`、`isVenv`、`prefix`、`basePrefix`；
- `modules`：`fitz`（PyMuPDF）等模块的 `ok` / `version`；
- `pip`：`ok` / `version` / `detail`；
- `ok`：整体是否满足插件要求。

环境自检报告（Web UI 与 `GET /paper-translator/api/env`）在此基础上提供：

- `platform` / `arch`、`checkedAt`；
- `python`：`path`、`version`、`implementation`、`source`、`isVenv`；
- `items`：逐项需求行（`python`、`pymupdf`、`chromium` 等），含 `level`（`blocking` /
  `degraded`）、`status`、`path`、`source`，浏览器行还有 `product`；
- `runtime`：`path`、`mode`、`envDir`、`isVenv`、`probeOk`、`modules`；
- `install`：`mode`、`dir`、`dirIsDefault`、`managed`、`exists`、`venvPython`（按平台路径形式：
  Windows 为 `Scripts\python.exe`，macOS/Linux 为 `bin/python`）；
- `blocking` / `degraded` / `needsInstall`，以及当前镜像源 `mirror` / `mirrors`。

### 界面中的位置

论文工作台（控制台）→ 侧边栏 → **环境 / Environment** 标签页。
只要有阻断级依赖缺失，顶栏就会出现警告横幅；此时点击翻译会被引导到该标签页，而不是直接失败。

### 模型设置与 API Key

侧边栏的 **模型 / Models** 标签页（与「环境」相邻）负责另一类运行时配置：翻译模型与随笔助手模型、
推理档位、批处理/并发、随笔上下文预算，以及各服务商的 API Key。它与环境自检的分工是：

- **环境** 决定“本机能不能跑”（Python、PyMuPDF、Chromium）；
- **模型** 决定“调用哪个模型、用多少预算”，不修改本机依赖。

模型页的预算默认都是“不限制”（`0`，不是“关闭”）：翻译批处理字符数/块数、四项随笔上下文预算与回合
超时；每项都提供“不限制”复选框与“充分大预设”按钮（批处理 `60000`/`100`/`8`、上下文
`200000`/`200000`/`200000`/`100000` 字节、回合超时 `120` 分钟），并发数默认 `8`（`1–32`）。推理
档位固定为 默认/Low/High/Max，不再提供 `off`；本版本未实现多智能体协作。

设置保存在 `<workspace>/.dsh-paper-translator/model-config.json`，API Key 写入 DSH 凭据服务（不写
日志、不回显）。完整字段、校验规则与 HTTP 接口见
[`DETAIL.md` → Model settings and API keys](DETAIL.md#model-settings-and-api-keys)。

### 镜像源

默认使用 PyPI；也可以选择镜像源，例如 `https://pypi.tuna.tsinghua.edu.cn/simple`。

### 字体（PDF 回退渲染）

最终交付的 PDF 由 Chromium 打印，CJK 字体来自系统：macOS 走 `Songti SC` / `PingFang SC` /
`Hiragino Sans GB`，Windows 走 `Microsoft YaHei` / `SimSun`，Linux 走 Noto CJK。**回退** PDF
（Chromium 不可用时由 PyMuPDF 生成）会嵌一个真实 CJK 字体文件：优先 Noto Serif SC，其次平台自带字体。
查找目录包括 Windows 字体目录、Linux 的 noto/arphic 目录、`/opt/homebrew/share/fonts`、
`/usr/local/share/fonts`，以及 macOS 的 `/System/Library/Fonts`、`/System/Library/Fonts/Supplemental`
（`Songti.ttc`、`Arial Unicode.ttf` 在这里）、`/Library/Fonts` 与 `~/Library/Fonts`。候选字体在嵌入前
会用 PyMuPDF 校验一次，无法嵌入的文件（例如某些系统的 `Songti.ttc`）会被跳过并记录警告；如果 PDF 中
出现 CJK 方框，安装 Noto CJK（例如 Debian/Ubuntu 的 `fonts-noto-cjk`）后重试。

### `cordis.patch.yml` 覆盖项（全部可选）

| 配置项 | 作用 |
| --- | --- |
| `pythonPath` | 覆盖自动探测的 Python 解释器 |
| `chromePath` | 覆盖自动探测的浏览器可执行文件 |
| `workspaceDir` | 覆盖自动探测的工作区目录 |
| `pythonEnvDir` | 覆盖默认的虚拟环境目录 |
| `pipMirror` | 覆盖 pip 镜像源 |

从 Web UI 保存的环境配置持久化在：

```
<workspace>/.dsh-paper-translator/env-config.json
```

### 安全说明

插件不会执行任意用户提供的 pip 包规格（spec）；安装内容仅限插件自身的依赖清单。

---

## Environment self-check (English)

The plugin no longer ships any machine-specific paths. `pythonPath`, `chromePath` and
`workspaceDir` default to empty strings and are auto-detected at runtime; set a value only to
override the detection result. The resolved plugin workspace is also the **only** source root: a
source PDF must be inside it and a path outside it is rejected (`workspaceDir` empty still means
“detect the workspace”; it adds no extra readable source directory).

Platform status: Windows is verified; macOS awaits real-DSH user verification; Linux is unverified
and currently not a maintained target (the environment discovery code is retained, but this release
makes no Linux support claim). See [`PLATFORMS.md`](PLATFORMS.md). The complete macOS setup (CLT,
interpreter, PyMuPDF, Chrome, worktree, local install and self-check) is in [`MACOS.md`](MACOS.md);
the two release lines and their process are in [`RELEASES.md`](RELEASES.md).

### When the check runs and what it covers

The dependency list below is checked before any translation starts:

| Dependency | Requirement | When missing |
| --- | --- | --- |
| Python interpreter | Python 3.8+ (3.10+ recommended) | Blocking: translation cannot start |
| PyMuPDF (`import fitz`) | 1.24+ | Blocking: install it from the plugin Web UI |
| Chromium-family browser (Chrome / Edge / Chromium / Brave) | Used for the headless LaTeX HTML→PDF pass | Degraded: HTML and Markdown are still produced, the PDF is skipped |

PyMuPDF is installed from the plugin Web UI. The browser only affects the final PDF; without it the
remaining outputs are produced as usual.

### Install target and virtual environment

By default the plugin creates a private virtual environment inside the plugin workspace:

```
<workspace>/.dsh-paper-translator/python-env
```

The interpreter inside that environment depends on the platform:

| Platform | Interpreter inside the venv |
| --- | --- |
| Windows | `Scripts\python.exe` |
| macOS / Linux | `bin/python` |

pip is always invoked as `<python> -m pip install …` (never by calling `Scripts\pip.exe`), so the
POSIX `bin/python` layout works unchanged. The user may instead use an existing interpreter ("use
the Python I already have") or choose a custom directory as the install target. Only missing
packages are installed; already-satisfied dependencies are never reinstalled.

**macOS signing note**: when the base interpreter lives inside an `.app` bundle (for example the
runtime shipped with DSH Desktop) it is signed with the app's Team ID under the hardened runtime, and
loading a pip-installed extension module (PyMuPDF's `.so`) fails with "different Team IDs". The panel
then creates the virtual environment with `--copies` and ad-hoc re-signs the **private copy**
(`codesign --force --sign -`); only the private venv is touched, never the installed application. A
failed re-sign is written to the install log together with the interpreter path.

### Python discovery order

1. The `pythonPath` config value, when set.
2. PATH commands: `py`, `python` on Windows; `python3`, `python` on macOS/Linux.
3. The runtime shipped with DSH Desktop (detected live from `DSH_PRIMARY_RUNTIME` / Electron's
   resources path: `<runtime>/dependencies/python/bin/python3`) — the one interpreter a clean Mac
   always has, so it ranks before the fixed install locations.
4. Common install locations (reference, not exhaustive):
   - **Windows**: `%LOCALAPPDATA%\Programs\Python\Python3*`, `%ProgramFiles%\Python\Python3*`
     (version descending), then `C:\Python313` … `C:\Python310`.
   - **macOS**: `/opt/homebrew/bin/python3` (Apple Silicon Homebrew), `/usr/local/bin/python3`
     (Intel Homebrew / python.org), `/usr/bin/python3` (Xcode Command Line Tools),
     `/opt/local/bin/python3` (MacPorts),
     `/Library/Frameworks/Python.framework/Versions/3.13|3.12|3.11/bin/python3`.
   - **Linux**: `/usr/bin/python3`, `/usr/local/bin/python3`, `/bin/python3`, and versioned
     `/usr/bin/python3.13|3.12|3.11|3.10`.
5. Finally the plugin's own virtual environment.

**Discovery prefers an interpreter that already satisfies the requirements.** The interpreter decides
which PyMuPDF build parses the PDF, and a build change moves inline-math span boundaries, so the
plugin does not silently switch a working machine to a bare interpreter that happens to come first on
`PATH`. It probes at most five candidates, takes the first one whose required modules import, and
keeps the first runnable interpreter only as the base the install flow builds the private environment
from. Once `<workspace>/.dsh-paper-translator/python-env` exists it is used on every run, so changing
`PATH` or adding another Python later does not move an installed machine.

On macOS without the Command Line Tools, `/usr/bin/python3` (and a `python` name that resolves to it)
is an Apple shim that opens an installer dialog; discovery resolves symlinks, skips the shim and moves
on. The Python 3.8 floor is enforced: an older interpreter is reported as a missing requirement with
an actionable hint instead of failing inside a script.

### Chromium discovery order

1. The `chromePath` config value.
2. The `DSH_CHROME_PATH` (checked first) and `CHROME_PATH` environment variables.
3. Common install locations (reference, not exhaustive):
   - **Windows**: `C:\Program Files\Google\Chrome\Application\chrome.exe`,
     `C:\Program Files (x86)\...`, `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`, the same
     structure for Microsoft Edge, `C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`,
     `C:\Program Files\Chromium\Application\chrome.exe`.
   - **macOS**: `/Applications/Google Chrome.app`, `/Applications/Microsoft Edge.app`,
     `/Applications/Chromium.app`, `/Applications/Brave Browser.app` (executable under
     `Contents/MacOS/<name>`), and the same apps under `$HOME/Applications`.
   - **Linux**: `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`, `/usr/bin/chromium`,
     `/usr/bin/chromium-browser`, `/usr/bin/microsoft-edge`, `/usr/bin/brave-browser`,
     `/opt/google/chrome/chrome`, `/snap/bin/chromium`.
4. Finally these names on `PATH`: `google-chrome`, `google-chrome-stable`, `chromium`,
   `chromium-browser`, `chrome`, `msedge`, `microsoft-edge`, `brave-browser`.

### Self-check output fields

`python/env_probe.py` prints one JSON object for the selected interpreter, with these main fields:

- `python`: `executable`, `version`, `isVenv`, `prefix`, `basePrefix`;
- `modules`: `ok`/`version` for `fitz` (PyMuPDF) and the other modules;
- `pip`: `ok` / `version` / `detail`;
- `ok`: whether the interpreter satisfies the plugin requirements.

The environment report (Web UI and `GET /paper-translator/api/env`) adds:

- `platform` / `arch`, `checkedAt`;
- `python`: `path`, `version`, `implementation`, `source`, `isVenv`;
- `items`: one row per requirement (`python`, `pymupdf`, `chromium`, …) with `level` (`blocking` /
  `degraded`), `status`, `path`, `source`, and `product` for the browser;
- `runtime`: `path`, `mode`, `envDir`, `isVenv`, `probeOk`, `modules`;
- `install`: `mode`, `dir`, `dirIsDefault`, `managed`, `exists`, `venvPython` (in the platform's path
  form: `Scripts\python.exe` on Windows, `bin/python` on macOS/Linux);
- `blocking` / `degraded` / `needsInstall`, plus the current mirror (`mirror` / `mirrors`).

### Where to find it in the UI

Paper workbench console → sidebar → **Environment / 环境** tab. As long as a blocking dependency is
missing, a warning banner is shown in the top bar; the translate action then routes to that tab
instead of failing.

### Model settings and API keys

The sidebar **Models / 模型** tab (next to Environment) configures a different runtime surface: the
translation and note-assistant models, reasoning tier, batching/concurrency, note context budgets
and provider API keys. The split is:

- **Environment** decides whether this machine can run (Python, PyMuPDF, Chromium);
- **Models** decides which model is called with which budget; it does not change local dependencies.

The Models tab's budgets default to **unlimited** (`0`, not “off”): translation batch chars/blocks,
the four note context budgets and the note turn timeout. Every budget has an “Unlimited” checkbox and
a “Generous preset” button (batch `60000`/`100`/`8`; context `200000`/`200000`/`200000`/`100000`
bytes; turn timeout `120` minutes), and concurrency defaults to `8` (`1–32`). Reasoning tiers are
fixed to Default/Low/High/Max (no more `off`); multi-agent collaboration is not implemented in this
release.

Settings live in `<workspace>/.dsh-paper-translator/model-config.json`; API keys are written to the
DSH credential store and are never logged or echoed. Full fields, validation rules and HTTP routes:
[`DETAIL.md` → Model settings and API keys](DETAIL.md#model-settings-and-api-keys).

### Mirror selection

PyPI is used by default. A mirror can be selected instead, for example
`https://pypi.tuna.tsinghua.edu.cn/simple`.

### Fonts (PDF fallback rendering)

The delivered PDF is printed by Chromium, so its CJK fonts come from the system: `Songti SC` /
`PingFang SC` / `Hiragino Sans GB` on macOS, `Microsoft YaHei` / `SimSun` on Windows, Noto CJK on
Linux. The PyMuPDF **fallback** PDF (used when Chromium is unavailable) embeds a real CJK file
instead: Noto Serif SC first, then the platform's own face. It searches the Windows font
directories, the Linux noto/arphic directories, `/opt/homebrew/share/fonts`,
`/usr/local/share/fonts`, and on macOS `/System/Library/Fonts`, `/System/Library/Fonts/Supplemental`
(`Songti.ttc`, `Arial Unicode.ttf` live there), `/Library/Fonts` and `~/Library/Fonts`. Every
candidate is validated with PyMuPDF before it is embedded, so a file that cannot be embedded (as
some system `Songti.ttc` builds cannot) is skipped with a warning. If CJK glyphs render as boxes,
install Noto CJK (for example `fonts-noto-cjk` on Debian/Ubuntu) and retry.

### `cordis.patch.yml` overrides (all optional)

| Config key | Purpose |
| --- | --- |
| `pythonPath` | Override the auto-detected Python interpreter |
| `chromePath` | Override the auto-detected browser executable |
| `workspaceDir` | Override the auto-detected workspace directory |
| `pythonEnvDir` | Override the default virtual environment directory |
| `pipMirror` | Override the pip mirror |

Environment values saved from the Web UI are persisted in:

```
<workspace>/.dsh-paper-translator/env-config.json
```

### Security note

The plugin never runs arbitrary user-supplied pip specs; installs are limited to the plugin's own
dependency manifest.
