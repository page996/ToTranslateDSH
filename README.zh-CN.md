# 论文 PDF 翻译

[English](README.md) | 简体中文

面向 DeepSeek Harness 的论文 PDF 翻译、素材库与双语阅读工作台插件：公式感知提取、联网校验术语、
LaTeX 排版输出 PDF/HTML/Markdown，以及文档级随笔、宿主权威的关系图、随笔文件记忆与证据树。

在插件的「模型」页配置翻译模型与随笔助手模型、推理档位、批处理/并发、上下文预算（默认不限制）和
各服务商 API Key；翻译与随笔回合会把论文文本发送给你选择的模型路由。

论文文件、随笔与产物只保存在插件工作区内，且**源 PDF 必须位于该工作区内**：解析到工作区外的路径在所有
平台都会被拒绝（macOS 线同样适用，旧的“Session 工作目录可作为源路径”回退已移除）。上传的随笔文件记忆
也保存在工作区；其文本预览与内容会作为上下文注入随笔回合，因此会发送给你配置的模型路由。外部网络访问仅
限术语联网校验和用户主动发起的论文下载。Windows 已完整验证；macOS 等待用户用真实 DSH 验证；Linux 未验证
且暂不列为维护目标（平台分支有单元测试、mock 测试在 CI 上运行，但只证明分支逻辑）；扫描版/纯图片 PDF
需要 OCR，暂不支持。

仓库：<https://github.com/page996/ToTranslateDSH> · 许可证：MIT · 需要 DSH >= 0.2.2-rc.5。

## 安装

当前 **Windows** 版：**1.14.3**，由 tag `v1.14.3` 触发
[Windows 发布工作流](.github/workflows/release-windows.yml) 自动构建并发布。macOS 由独立的
`macos-<版本>` 线发布：`main` 合入 `macos-1.14.3` 后产出 `dsh-paper-translator-1.14.3-macos.tgz`
（见 [docs/RELEASES.md](docs/RELEASES.md)）。此版本没有 Linux 构建。

目前通过 GitHub Releases 分发（npm 发布暂不可用）：

1. 从[最新 Release](https://github.com/page996/ToTranslateDSH/releases/latest) 下载
   `dsh-paper-translator-1.14.3-windows.tgz`。
2. 作为本地 DSH 包安装，例如：
   ```bash
   dsh plugin --profile <name> add <path-to-tgz>
   ```
   或在 DSH 插件页面使用本地路径安装。
3. 重载 DSH。

包名仍为 `@page996/dsh-paper-translator`；npm registry 发布暂时停用。

**1.14.3** 修复 Harness 内页面反复出现的「missing or invalid paper-translator authentication」和工作台
窗口「无法确定本地服务地址」两个问题：插件改用 DSH 0.4 文档化的路由准入（carrier Peer）；系统浏览器
工作台用一次性 launch nonce 换取 HttpOnly 会话 cookie，API token 不再出现在 URL 和 `/api/health` 中
（文件链接只带独立的只读文件 token，重载即轮换）。
插件重载后，已打开的工作台需要从 Harness 插件重新打开。详见 [HTTP API 一览](docs/DETAIL.zh.md#http-api-一览)。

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
  文本块记录版式样式，用于还原文档结构；目录页会按行重建为可翻译的目录条目（成品输出带引导点目录），
  图注/图只从真实标签识别，正文段落不会再被冻成不可翻译的表格/图片裁切。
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
- **文档级随笔** — 每个随笔节点都是一个真实的 DSH 会话，带按需的原文访问、多文件附件、持久文件记忆、
  可点击的引用标记和回合后的标题刷新。
  [详情](docs/DETAIL.zh.md#document-scoped-notes)
- **持久文件记忆** — 在工作台的随笔面板上传文本、笔记或二进制文件；它们跨回合持久保存，以
  `[file-memory]` 上下文块注入（预算复用随笔附件预算），可由本节点作用域的
  `file_memory_list`/`file_memory_read` 工具读取，在关系图节点上显示为 `kind:'file-memory'` 产物，
  并在创建子节点时自动继承（不复制文件；删除按引用计数；每个随笔根 100 个上限、文本预览 5000 字符）。
  [详情](docs/DETAIL.zh.md#persistent-file-memory)
- **文档关系图与证据树** — 宿主权威的随笔关系图（软删除墓碑 + 只追加变更日志），支持把已删除节点
  **永久移除**（连同关联边与笔记文件；审计日志保留历史），删除弹窗可勾选“本次启动不再提示”；另有
  全文档共享的内容寻址证据树。关系图只有一个入口——工作台**图** tab 与其弹出窗口——并与随笔面板保持
  同步。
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
- 该面板随本插件版本提供；在仍运行旧插件构建的 Host 上会显示可读的“未启用”降级状态。
- 本版本没有连通性测试按钮：配置好的路由会在第一次真实翻译或随笔回合中被使用。完整字段与校验规则见
  [DETAIL → 模型设置与 API Key](docs/DETAIL.zh.md#model-settings-and-api-keys)。

## 平台支持

| 平台 | 状态 | 证据 |
|---|---|---|
| Windows | **已验证** | 在维护者机器上跑通完整链路：DSH host、Python/PyMuPDF 提取、无头 Chrome 输出 PDF。 |
| macOS | **等待用户真实验证** | 平台分支有单元测试，mock 测试在 CI 的 `macos-latest` 上运行；真实 DSH + PyMuPDF + Chrome 等待用户验证。 |
| Linux | **未验证，暂不列为维护目标** | 本版本未测试，当前不列为维护目标。平台探测代码与 CI 的 `ubuntu-latest` mocked 分支保留，但 CI 只证明分支逻辑，不代表真实运行。 |

插件依赖本机 Python 3.8+（推荐 3.10+）与 Chromium 内核浏览器来输出 PDF（没有浏览器时只产出 HTML 与
Markdown）。插件自建虚拟环境中，Windows 的解释器路径是 `Scripts\python.exe`，macOS/Linux 是
`bin/python`。所有平台都只允许插件工作区作为源目录：源 PDF 必须解析到工作区内（`workspaceDir` 已设置
时以它为准，否则使用宿主工作目录），macOS 线同样收紧为仅工作区。探测顺序、常见安装位置与如何提供
macOS 证据见 [docs/PLATFORMS.md](docs/PLATFORMS.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/DETAIL.zh.md](docs/DETAIL.zh.md) | 完整参考：功能（含持久文件记忆）、架构、HTTP API、配置、数据目录、契约边界与已知限制。 |
| [docs/PLATFORMS.md](docs/PLATFORMS.md) | 平台支持矩阵、解释器/浏览器探测、证据层级与排查。 |
| [docs/RELEASES.md](docs/RELEASES.md) | 版本线、tag/资产不变式、Windows 自动发布与 macOS 发布流程。 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 开发环境、分支模型、测试矩阵与评审/验证路径。 |
| [docs/MACOS.md](docs/MACOS.md) | macOS 配置手册：worktree、本地安装、环境自检、测试与常见问题。 |
| [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md) | 环境自检、依赖清单、安装目标、镜像源与覆盖项。 |
| [docs/README.md](docs/README.md) | 随包发布的文档索引。 |
| [README.md](README.md) | English landing page（英文入口页）。 |

## 许可证

MIT，见 [LICENSE](LICENSE)。源码与问题反馈：<https://github.com/page996/ToTranslateDSH>。
