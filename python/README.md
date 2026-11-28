# Python environment for the paper-translator plugin

The translation pipeline (`extract_paper.py`, `pages_to_png.py`,
`render_paper.py`, ...) needs **PyMuPDF** (`import fitz` / `import pymupdf`)
to open PDFs, read text and layout, and render figure/formula crops.
Everything else it imports comes from the Python standard library, so
`requirements.txt` lists exactly one third-party dependency.

By default the plugin's Web UI **Environment** panel creates a private virtual
environment inside the plugin workspace and installs **only the missing**
packages from `requirements.txt`; an already-satisfied PyMuPDF is left
untouched. If you prefer, point the panel at an existing interpreter or at a
custom directory for that environment instead.

Manual fallback, for any interpreter you want the plugin to use:

```powershell
"<python>" -m pip install "PyMuPDF>=1.24,<2"
```

Behind a slow mirror, or in mainland China, add the Tsinghua mirror:

```powershell
"<python>" -m pip install "PyMuPDF>=1.24,<2" -i https://pypi.tuna.tsinghua.edu.cn/simple
```

## 中文说明

翻译流水线需要 **PyMuPDF**（`import fitz` / `import pymupdf`）来解析 PDF、
提取版面并渲染图表与公式截图；其余依赖都来自 Python 标准库，因此
`requirements.txt` 只有这一项第三方依赖。

插件 Web UI 的 **Environment（环境）** 面板默认在插件工作区内创建私有虚拟
环境，并且**只安装缺失的包**：已经满足要求的 PyMuPDF 不会被重装。你也可以
让它复用已有的解释器，或把环境放到自定义目录。

手动安装兜底命令见上方代码块；国内网络可追加清华镜像
`-i https://pypi.tuna.tsinghua.edu.cn/simple`。
