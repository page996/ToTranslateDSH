# Environment self-check / 环境自检

This document describes how the plugin checks and prepares its runtime environment.
The Chinese version comes first, followed by the English version.

## 环境自检（中文）

插件不再内置任何与本机相关的路径。`pythonPath`、`chromePath`、`workspaceDir`
默认都是空字符串，由插件在运行时自动探测；只有需要覆盖探测结果时才填写具体值。

### 检查时机与依赖清单

每次开始翻译之前，插件都会先检查下面这些依赖：

| 依赖 | 要求 | 缺失时的结果 |
| --- | --- | --- |
| Python 解释器 | Python 3.8 及以上 | 阻断：无法开始翻译 |
| PyMuPDF（`import fitz`） | 1.24 及以上 | 阻断：可在插件 Web UI 中安装 |
| Chromium 系浏览器（Chrome / Edge / Chromium / Brave） | 用于无头 LaTeX HTML→PDF 打印 | 降级：仍产出 HTML 与 Markdown，跳过 PDF |

其中 PyMuPDF 由插件 Web UI 直接安装；浏览器只影响最终 PDF，缺失时其余产物照常生成。

### 安装目标

默认情况下，插件在工作区内创建私有虚拟环境：

```
<workspace>/.dsh-paper-translator/python-env
```

用户也可以改用已有的 Python 解释器（即“使用我已安装的 Python”），或指定一个
自定义目录作为安装目标。安装时只安装缺失的包；已经满足的依赖不会被重复安装。

### 镜像源

默认使用 PyPI；也可以选择镜像源，例如
`https://pypi.tuna.tsinghua.edu.cn/simple`。

### 在界面中的位置

论文工作台（控制台）→ 侧边栏 → **环境 / Environment** 标签页。
只要有阻断级依赖缺失，顶栏就会出现警告横幅；此时点击翻译会被引导到该标签页，
而不是直接失败。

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
`workspaceDir` default to empty strings and are auto-detected at runtime; set a value
only to override the detection result.

### When the check runs and what it covers

The dependency list below is checked before any translation starts:

| Dependency | Requirement | When missing |
| --- | --- | --- |
| Python interpreter | Python 3.8+ | Blocking: translation cannot start |
| PyMuPDF (`import fitz`) | 1.24+ | Blocking: install it from the plugin Web UI |
| Chromium-family browser (Chrome / Edge / Chromium / Brave) | Used for the headless LaTeX HTML→PDF pass | Degraded: HTML and Markdown are still produced, the PDF is skipped |

PyMuPDF is installed from the plugin Web UI. The browser only affects the final PDF;
without it the remaining outputs are produced as usual.

### Install target

By default the plugin creates a private virtual environment inside the plugin
workspace:

```
<workspace>/.dsh-paper-translator/python-env
```

The user may instead use an existing interpreter ("use the Python I already have") or
choose a custom directory as the install target. Only missing packages are installed;
already-satisfied dependencies are never reinstalled.

### Mirror selection

PyPI is used by default. A mirror can be selected instead, for example
`https://pypi.tuna.tsinghua.edu.cn/simple`.

### Where to find it in the UI

Paper workbench console → sidebar → **Environment / 环境** tab. As long as a blocking
dependency is missing, a warning banner is shown in the top bar; the translate action
then routes to that tab instead of failing.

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

The plugin never runs arbitrary user-supplied pip specs; installs are limited to the
plugin's own dependency manifest.
