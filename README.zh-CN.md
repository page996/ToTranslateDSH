# 论文 PDF 翻译

[English](README.md) | 简体中文

面向 DeepSeek Harness 的论文 PDF 翻译、素材库与双语阅读工作台插件：公式感知提取、联网校验术语、
LaTeX 排版输出 PDF/HTML/Markdown，以及文档级随笔、宿主权威的关系图与证据树。

在插件的「模型」页配置翻译模型与随笔助手模型、推理档位、批处理/并发、上下文预算（默认不限制）和
各服务商 API Key；翻译与随笔回合会把论文文本发送给你选择的模型路由。

论文文件、随笔与产物只保存在插件工作区内，外部网络访问仅限术语联网校验和用户主动发起的论文下载。
Windows 已完整验证；macOS 等待用户用真实 DSH 验证；Linux 未验证且暂不列为维护目标（平台分支有单元
测试、mock 测试在 CI 上运行，但只证明分支逻辑）；扫描版/纯图片 PDF 需要 OCR，暂不支持。

仓库：<https://github.com/page996/ToTranslateDSH> · 许可证：MIT · 需要 DSH >= 0.2.2-rc.5。

## 安装

当前版本：**1.12.0**。代码本身与平台无关（纯 JavaScript 加上它调用的 Python 脚本），但发布的
资产按“验证平台”标注：已发布的 **Windows** 版（`dsh-paper-translator-1.12.0-windows.tgz`）保持不动，
本 macOS 适配版使用**同一个版本号**、以单独的 `(macOS)` release 发布
（`dsh-paper-translator-1.12.0-macos.tgz`）。与平台相关的是本机运行时，插件每次启动都会实时探测它，
既不内置解释器，也不写死任何路径。各平台的验证层级见[平台支持](#平台支持)。

目前通过 GitHub Releases 分发（npm 发布暂不可用）：

1. macOS：从[Releases 页面](https://github.com/page996/ToTranslateDSH/releases)的 **(macOS)** release
   下载 `dsh-paper-translator-1.12.0-macos.tgz`；Windows 用户继续使用已发布的
   `dsh-paper-translator-1.12.0-windows.tgz`，该 release 不变。
2. 作为本地 DSH 包安装，例如：
   ```bash
   dsh plugin --profile <name> add <path-to-tgz>
   ```
   或在 DSH 插件页面使用本地路径安装。
3. 重载 DSH（或重新打开插件页面），进入插件的**「环境」**页。每次启动都会重新检查 Python、
   PyMuPDF 与 Chromium 内核浏览器；缺失项可在该页面一键安装，因此从未配置过 Python 开发环境的机器
   也会被逐步引导完成，而不是在第一次翻译时才失败。

包名仍为 `@page996/dsh-paper-translator`；npm registry 发布暂时停用。

## 60 秒快速开始

1. 重载 DSH，打开插件页面，切换到侧边栏的**环境**标签页。依赖自检会自动运行，在页面里安装缺失的
   Python / PyMuPDF 依赖（Chromium 内核浏览器可选，但输出 PDF 需要它）。
2. 可选：打开**模型**页，选择翻译模型、推理档位（默认/Low/High/Max）、批处理/并发、随笔上下文预算
   并填写 API Key。预算默认“不限制”（存为 `0`），每项都有“充分大预设”一键值；模型字段留空表示
   “跟随 DSH 默认”。
3. 在**素材库**上传论文 PDF，单击文档打开页内阅读器，选择目标语言并开始翻译。
4. 在**任务与队列**里跟踪进度；完成后在控制台阅读器或可选的工作台窗口中阅读左右对照译文。

## 功能要点

- **公式感知提取** — 用 PyMuPDF 按阅读顺序提取文本层，依据数学字体/几何信息识别行间公式，并为每个
  文本块记录版式样式，用于还原文档结构。
  [详情](docs/DETAIL.zh.md#formula-aware-extraction)
- **联网校验术语** — 每个关键词恰好一次 `web.search` 查询，术语数量由模型决定，词表包含术语 /
  译名 / 领域 / 释义 / 用法 / 来源六列。
  [详情](docs/DETAIL.zh.md#web-verified-terminology)
- **带完整性审计的翻译** — 分块翻译并用占位符保护公式、引用、数字和 URL，翻译后再做一轮审计，避免
  内容被悄悄丢失。
  [详情](docs/DETAIL.zh.md#translation-with-integrity-audit)
- **公式修复与质量门禁** — 行内公式修复、基于页面裁图的视觉行间公式重建（带确定性回退），以及确定性
  检查 + 视觉页面检查的质量门禁。
  [详情](docs/DETAIL.zh.md#equation-repair-and-quality-gate)
- **LaTeX 渲染与 PDF** — 生成自包含的打印 HTML（内含任务本地 KaTeX 与原图裁切），由无头 Chromium
  打印成 `translated.pdf`，同时产出 HTML、Markdown 与审计元数据。
  [详情](docs/DETAIL.zh.md#latex-rendering-and-pdf)
- **素材库与文档工作区** — 支持多级文件夹、PDF/Word 上传；每篇文档都有独立工作区保存文件与完整产物，
  文件 API 对插件自管目录使用一次性审批。
  [详情](docs/DETAIL.zh.md#material-library-and-document-workspace)
- **连续双语阅读器** — 左右两栏各自滚动的论文页面，还原标题层级、字号、缩进、列表、图与表；左键
  单击选中句子配对（右键菜单不变），双击句子（或开启**自动对齐**后悬停）会把对侧栏滚动到首行同高，
  黄底高亮带限制在本行内，不遮挡相邻行。
  [详情](docs/DETAIL.zh.md#continuous-bilingual-reader)
- **文档级随笔** — 每个随笔节点都是一个真实的 DSH 会话，带按需的原文访问、多文件附件、可点击的引用
  标记和回合后的标题刷新。
  [详情](docs/DETAIL.zh.md#document-scoped-notes)
- **文档关系图与证据树** — 宿主权威的随笔关系图（软删除墓碑 + 只追加变更日志），以及全文档共享的
  内容寻址证据树。
  [详情](docs/DETAIL.zh.md#document-graph-and-evidence-tree)
- **模型设置与 API Key** — 在同一个**模型**页配置翻译模型与随笔助手模型、默认/Low/High/Max 推理
  档位、默认不限制的预算与充分大预设、批处理/并发，以及各服务商 API Key。
  [详情](docs/DETAIL.zh.md#model-settings-and-api-keys)

## 模型配置

侧边栏的**模型**页配置翻译模型（服务商、模型、推理档位、分阶段覆盖、批处理字符数/块数、并发数）与
随笔助手模型（服务商、模型、推理档位、四项上下文预算、回合超时），以及各服务商的 **API Key**。

- 推理档位固定为 **默认 / Low / High / Max**（存为 `''/low/high/max`）；旧值 `off` 会迁移为“默认”。
  本版本**未实现多智能体协作**：面板没有 agent 团队控件，两条链路都使用配置的单一模型路由。
- 预算**默认不限制**（`0`）：翻译批处理字符数/块数、四项随笔上下文预算与回合超时。`0` 表示
  “不设上限地翻译/注入”，不是“关闭”。范围：批处理字符数与每项上下文预算 `0–1000000`，批块数
  `0–1000`，回合超时 `0–1440` 分钟，并发数 `1–32`（默认 `8`）。
- **充分大预设**按钮一键填入有界值；每项预算另有“不限制”复选框（勾选 = `0`）。预设值：批处理字符
  `60000`、块数 `100`、并发 `8`；上下文 `200000`/`200000`/`200000`/`100000` 字节；回合超时
  `120` 分钟。
- 设置保存在插件数据目录（`<workspace>/.dsh-paper-translator/model-config.json`），无需重载插件即可
  生效；模型字段留空时继续跟随 DSH 默认路由。升级时保留用户调过的值；完全未改动的旧默认预算会升级为
  新的“不限制”默认值。
- API Key 写入 DSH 凭据服务，不写日志、不回显到浏览器；若某个服务商没有声明的凭据引用，需要先在
  DSH 的模型设置里配置它。
- 该面板需要插件 **1.12.0**；在旧 Host 上会显示可读的“未启用”降级状态。
- 本版本没有连通性测试按钮：配置好的路由会在第一次真实翻译或随笔回合中被使用。完整字段与校验规则见
  [DETAIL → 模型设置与 API Key](docs/DETAIL.zh.md#model-settings-and-api-keys)。

## 平台支持

| 平台 | 状态 | 证据 |
|---|---|---|
| Windows | **已验证** | 在维护者机器上跑通完整链路：DSH host、Python/PyMuPDF 提取、无头 Chrome 输出 PDF。 |
| macOS | **已验证（1.12.0）** | 真实 DSH Desktop 宿主（arm64）：实时环境检测找到本机 Python 与 Chrome；真实 PyMuPDF 提取 + 无头 Chrome 的 extract → translate → render → PDF 全链路通过；mock 套件与平台断言在同一台机器上通过。 |
| Linux | **未验证，暂不列为维护目标** | 本版本未测试，当前不列为维护目标。平台探测代码与 CI 的 `ubuntu-latest` mocked 分支保留，但 CI 只证明分支逻辑，不代表真实运行。 |

### 版本线

Windows 与 macOS 是两条**版本号对齐**、但独立测试与独立发布的版本线：Windows 在 `main`
（`ci.yml`、tag `v<版本>`、`-windows.tgz`），macOS 在 `macos-<版本>`（`ci-macos.yml`、tag
`v<版本>-macos`、`-macos.tgz`，发布前必须通过真实 macOS 工具链 job）。规则、CI job 设计与维护流程见
[docs/RELEASES.md](docs/RELEASES.md)。

插件依赖本机 Python 3.8+（最低版本会被校验并在「环境」页反映；推荐 3.10+）与 Chromium 内核浏览器来
输出 PDF（没有浏览器时只产出 HTML 与 Markdown）。插件自建虚拟环境中，Windows 的解释器路径是
`Scripts\python.exe`，macOS/Linux 是 `bin/python`。本机信息没有写进代码：解释器、浏览器和工作区都在
每次启动时按当前机器探测。探测顺序、常见安装位置与排查见 [docs/PLATFORMS.md](docs/PLATFORMS.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/DETAIL.zh.md](docs/DETAIL.zh.md) | 完整参考：功能、架构、HTTP API、配置、数据目录、契约边界与已知限制。 |
| [docs/PLATFORMS.md](docs/PLATFORMS.md) | 平台支持矩阵、解释器/浏览器探测、证据层级与排查。 |
| [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md) | 环境自检、依赖清单、安装目标、镜像源与覆盖项。 |
| [docs/README.md](docs/README.md) | 随包发布的文档索引。 |
| [README.md](README.md) | English landing page（英文入口页）。 |

## 许可证

MIT，见 [LICENSE](LICENSE)。源码与问题反馈：<https://github.com/page996/ToTranslateDSH>。
