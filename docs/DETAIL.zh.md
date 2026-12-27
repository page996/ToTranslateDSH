# 论文 PDF 翻译 — 详细参考

[English](DETAIL.md) | 简体中文

[返回中文入口页](../README.zh-CN.md) · [English README](../README.md) · [平台支持](PLATFORMS.md) · [环境自检](ENVIRONMENT.md)

本文是插件的完整参考。[README](../README.zh-CN.md) 是入口页；功能细节、架构、HTTP API、配置、
数据目录、契约边界与已知限制都集中在这里。

## 目录

1. [公式感知提取](#公式感知提取)
2. [联网校验术语](#联网校验术语)
3. [带完整性审计的翻译](#带完整性审计的翻译)
4. [公式修复与质量门禁](#公式修复与质量门禁)
5. [LaTeX 渲染与 PDF](#latex-渲染与-pdf)
6. [素材库与文档工作区](#素材库与文档工作区)
7. [连续双语阅读器](#连续双语阅读器)
8. [文档级随笔](#文档级随笔)
9. [文件记忆](#文件记忆)
10. [文档关系图与证据树](#文档关系图与证据树)
11. [运行时技能坞](#运行时技能坞)
12. [模型设置与 API Key](#模型设置与-api-key)
13. [架构](#架构)
14. [HTTP API 一览](#http-api-一览)
15. [配置](#配置)
16. [数据目录结构](#数据目录结构)
17. [任务产物与可观测性](#任务产物与可观测性)
18. [契约与边界](#契约与边界)
19. [引用与上下文标记](#引用与上下文标记)
20. [平台支持](#平台支持)
21. [已知限制](#已知限制)
22. [开发、测试与 CI](#开发测试与-ci)

<a id="formula-aware-extraction"></a>
## 公式感知提取

PyMuPDF 逐页提取文本几何信息；段落按阅读顺序合并，行间公式依据数学字体/几何特征识别，并用两级
字体分类避免误判（优先强数学证据；TeX Gyre / Latin Modern / STIX Two Text 字族被保护为正文文本
字体）。同时记录页面旋转与页面固有裁切方向，输出的 LaTeX 只含 ASCII，并用 KaTeX 校验。

提取还会为每个文本块附加**阅读样式**（字号比例、粗细、斜体、对齐、首行/左缩进、行高、段间距、列表
类型/标记）以及 `source.bodySize` / `source.bodyLeading`；宿主据此生成 ReaderModelV2，从不改变文本块
的顺序、文本或类型。

**目录页。** 目录页是「编号 标题 .... 页码」的行网格；整页合并成一个段落（或把右对齐页码留成孤立数字
段落）会让译文目录不可读。现在目录页会被确定性重建成逐行 `toc_entry` 块：`text` 只含可翻译标题，
`number`、`level`、`toc_page`（原印刷页码）是翻译不触碰的结构字段；渲染器输出带引导点的目录行
（编号、标题、页码），阅读器保留同一组字段。多栏目录按栏读取，折行标题合并回对应条目。

**浮动体误判。** 只有真正的图注标签（`Table 2.1: ...`、`Figure A.3 — ...`）才算图注，正文中以表格
引用开头的段落（"Table 2.1 shows the sizes ..."）不再被当成图注——否则该段落会被启发式表格裁图吞掉，
既没有译文又变成无法悬停对照的图片。启发式表格区域还必须像「短单元格行」而不是折行正文；正文行背后成簇
的细小填充矩形（行内代码高亮）也不再被当成图形素材。

**原始素材按索引固定。** 每个图/表只裁切一次（约 300 dpi；图的裁切范围是其图注上方矢量图形的并集，
表的裁切范围扩展到检测到的表格线，两者都只保留原始像素）。裁切文件复制到
`assets/locked/asset-NNN-*.png` 并登记在 `assets/manifest.json`
（`index, id, kind, bbox, width, height, orientation, rotation, sha256`）；渲染器按 `asset_index`
插入未经修改的原图。表格**从不**用翻译后的单元格重建。插件不使用 OCR：文本层始终是主要提取路径，
视觉模型只用于行间公式重建与页面质检。

<a id="web-verified-terminology"></a>
## 联网校验术语

对标题、摘要、各级标题和开头段落做一次深读，由模型决定关键术语及其数量（`maxTerms: 0` 为默认；
4–64 只是为兼容保留的软上限）。每个术语恰好发起**一次** `ctx.web.search` 查询，再由一个精炼步骤
核对证据；每个条目包含 `术语 / 译名 / 领域 / 释义 / 用法 / 来源[{title,url}]`（来源标题会清洗为
纯文本）。附录与界面只展示这六列；不产出置信度与状态徽章，`health.glossaryApi` 公布该契约。

<a id="translation-with-integrity-audit"></a>
## 带完整性审计的翻译

结合已校验的词表逐块翻译：默认不设批处理预算（`batchChars: 0` / `batchBlocks: 0` = 不限制），并发
请求数 `8`；可在「模型」页设置保守上限。失败或不完整的分批会被拆分到单块重试，并加大输出预算、限制
请求预算（`max(2, 2×块数)`）；仍然失败的块保留原文，并附带诚实警告。

公式、引用、数字和 URL 通过占位符保护。丢失占位符的译文会重试，仍失败则回退到原文块，确保公式不会被
悄悄破坏。文本分批完成后，所有通过共享谓词 `isProseTranslatableBlock` 的块都会审计（空译文 / 仍是
英文原文 / 仍是 `\(\mathrm{...}\)` 包裹 / CJK 目标下没有目标语言字符）。伪代码行、图/表图例行、纯
数学片段以及非正文的提取残留（链接/DOI/arXiv 行、作者/单位行、参考文献作者列表与续行、表格单元格/
数字堆、模型标签行）按“逐字保留”处理，不计入未翻译；普通段落与词形标题则计入。失败的块获得一轮
重译；只有第二次审计确认才计为已修复，因此
`untranslated_initial/repaired/remaining` 满足 `repaired + remaining == initial`。剩余块 id 通过
`untranslated` 发布，界面据此显示诚实的未翻译标记。

<a id="equation-repair-and-quality-gate"></a>
## 公式修复与质量门禁

行内公式片段由专门的低预算步骤修复。默认（`equationRepair: "vision"`）每个行间公式都由视觉模型
根据页面裁图重建：每请求最多 4 张裁图、低推理、一轮主流程，带单裁图降级重试，并以确定性提取器
LaTeX 兜底（模型 LaTeX 会先经 `normalizeVisionLatex` 归一化，再做 KaTeX/结构校验）；被判定为正文的
裁图会降级为文本并翻译。若视觉与确定性提取都无法得到 KaTeX 合法 LaTeX 但原始裁图存在，渲染器会把该
裁图作为最后手段的 `image_fallback` 保留（质量门禁记 `warn`，可在
`vision-equations.json`/`qa-report.json`/任务结果中审计）。`all` 是同一条视觉路径的兼容别名，`auto`
保留“确定性结果可用时省一次模型调用”的行为，`text` 是显式的旧版文本重建实验。所有模式都可按任务覆盖。

只有同时满足以下条件任务才可阅读：状态为 `completed`、最终对齐已写入、`translated.html` 存在且不是
渲染器兜底产物、质量门禁不是 `blocked`；`translationReady`/`compareReady`/`readerReady` 由此派生，
运行中的任务绝不发布 ready 标记。`qa` 阶段执行确定性检查（每个行间公式能被 KaTeX 解析或是有审计的
`image_fallback`；未翻译率 ≤2%，且共享谓词下不存在连续 2 个以上未翻译块；无裸 `\(`/`\[` 残留；行内
公式合理性告警；图片插入数量；渲染产物），并执行分批视觉页面检查（`qaMode: full|sample|off`，
每请求 4 页，页面 PNG 由 `python/pages_to_png.py` 生成，280 秒墙钟预算），产出 `qa-report.json`。
紧凑字段 `publicJob.qualityGate = {status, checked, issues}` 驱动界面：`blocked` 时阅读器关闭并给出
原因与重试入口（用户仍可带质量警告显式打开译文），`warn` 时保持可读并显示问题摘要。每个任务都会探测
视觉能力：若配置的路由不接受图片输入，公式阶段回退到旧版文本重建 *auto* 策略并标记
`vision_available=false`（空的 `vision-equations.json`），质检降级为确定性检查并记警告——绝不会让任务
失败，也不会伪造 `passed`。

<a id="latex-rendering-and-pdf"></a>
## LaTeX 渲染与 PDF

Python 渲染器生成自包含的打印 HTML（任务本地 KaTeX + 原图裁切），再由**无头 Chromium** 打印为
`translated.pdf`（真正的矢量公式，而不是看起来相似的 Unicode 字符）。同时产出网页预览、Markdown 与
审计元数据。KaTeX（0.16.22）内置于 `assets/katex/`，每个任务获得一份本地副本，使 `file://` 打印
HTML 自包含；需要时可执行 `python tools/fetch_katex.py` 重新获取。

<a id="material-library-and-document-workspace"></a>
## 素材库与文档工作区

素材库独立于任务队列：支持多级文件夹、PDF/Word 上传、导入工作区文件、重命名/移动/删除以及来源流。
每个文档都有宿主管理的工作区
（`<docsRoot>/<docId>/{source,work,output,notes,graph,evidence}`）和文件 API
（列出/上传/建目录/删除/带 Range 读取）。列出与读取是开放的；但对插件自管目录
（`notes/`、`graph/`、`evidence/`）的写、删、建目录需要一次性用户审批：从文件审批路由申请，用户批准后
带 `X-PT-Approval` 重放请求。已完成任务的完整产物会聚合进文档工作区，Word/Office 文档还可选只读预览。
单击文档只在页内阅读器打开，不会创建任务；显式“在工作台窗口打开”只会打开一次独立窗口。控制台任务
队列可取消运行中的任务、删除已结束任务的记录与目录（已聚合进文档工作区的产物保留）；素材库接受 PDF
与 Word 文件，但翻译任务只接受 PDF。

<a id="continuous-bilingual-reader"></a>
## 连续双语阅读器

宿主构建 **ReaderModelV2**（`GET /paper-translator/api/jobs/<id>/reader`，`version: 2`）：把提取块
（含每块阅读样式）、译文、素材清单和确定性句子对齐 v2（全局句子 id，1:1/1:N/N:M/未配对，
生成器 `compare-v2.4`）组合成一个阅读模型——前置信息块（标题/作者/摘要，缺失时合成）、按文档顺序的
块（`kind`/`level`/`number`）、`source`/`target`、必需的 11 字段 `style`、句子/配对 id，以及各类型
对应的图/表/公式/代码/脚注载荷。宿主只负责把对齐的句子/配对映射到块上，从不重新切分文本，也从不返回
HTML。

共享渲染器（`assets/doc-reader.js` + `doc-reader.css`，`window.PTDocReader`）在工作台窗口与
`reader.html` 中把模型渲染为**左右两栏连续论文页面**（左原文、右译文）：每栏都是独立的
`overflow:auto` 滚动容器，**没有持续的滚动同步**——两栏只通过下文所述的显式、一次性自动对齐联动。
鼠标悬停某个句子时，两侧同一配对（可能在屏幕外）会被标记；自动对齐关闭时悬停不会滚动。文档结构按
每块样式还原——标题层级、字号、首行/左缩进、行高、段间距、列表标记，以及按文档顺序排列的图/表/公式/
代码/脚注/参考文献——两侧列表标记一致，图表使用原始裁切。阅读排版使用统一的衬线字体栈（优先拉丁
字体，其次已安装的 Regular `"Noto Serif SC"` CJK 字体及其回退字体），含 CJK 的块使用 1.42×字号的
显示行高下限，非 CJK 块保持提取到的行高。点击句子会在两侧标记为当前配对但不滚动；**双击**句子则
无条件把对侧栏滚动一次，使配对两侧的首行处于同一视口高度；开启**自动对齐**后，悬停配对变化也会执行
同样的对齐。开关位于 `reader.html` 工具栏缩放控件旁、工作台工具栏“对照”开关旁，持久化在
`localStorage['pt.readerAutoAlign']`（默认关闭，两个页面共用），且不改变左键选中或右键菜单语义。
对齐在需要时会渲染仍处于懒加载状态的对侧分段（绝不全量渲染），未配对句子静默无操作，且是一次性的：
缩放/分屏/窗口变化后不会持续保持。句子悬停/选中与引用的黄底高亮绘制为以文字为中心的 0.95em
背景带（换行分段各自 clone，无纵向 padding、无 box-shadow），因此只落在本行内，不会覆盖相邻行的
字母；正文行高不变。另外提供单栏模式、可拖动分隔条（20–80%，双击恢复 50%）、独立缩放（工作台
60–240%，`reader.html` 80–160%）以及显式的“未翻译”标记。长文档每栏按 24 块分段懒渲染；公式在
接近视口时水合，KaTeX 失败或正文 `\mathrm{...}` 会显示 `[公式]` 徽章
而不是裸 LaTeX。两个界面都只接受 `version === 2` 数据：v1 载荷在 `reader.html` 显示可读的“阅读数据
版本过旧”状态，工作台在 404/409/v1/挂载失败时回退到 `reader.html` iframe。两者都只为已完成且可读的
任务打开——运行中的任务显示阶段/进度，而不是半成品阅读器。

<a id="document-scoped-notes"></a>
## 文档级随笔

工作台右侧栏有 文件/随笔/图/证据/技能 五个标签页；每个随笔节点（根或子节点）都由**自己的真实 DSH
会话**支撑（标准 agent preset 加基础工具，另有 9 个 agent 作用域文档工具——2 个图、3 个证据、4 个
原文工具；工作区沙箱、usage、审批固定为 `never`、官方 resume；会话通过宿主 `state()`/`events()` 历史
API 被动读取，`inspect()` 仅作旧版兜底）。随笔以 NDJSON 流式输出（`skill-context`、`graph-context`、
`article-context`、`edge-context`、`attachments-context`、`file-memory`、`session`、`accepted`、`turn-start`、
`todo-write`、`request-header`、`text-delta`/`reasoning-delta`、`assistant-final`、
`tool-call`/`tool-result`、`turn-end`、`citations`、`naming`、`error`、`done`）。

对话按**每回合一张任务简报卡片**渲染：状态图标 + 固定的“任务简报”标签 + 当前动作/状态 +
`耗时 · 步骤数` + “步骤 N”开关、一行方法说明（仅实时回合；完整思维链从不渲染），运行中还会显示下一个
待办步骤。工具调用/结果、待办快照与错误帧合并进**默认折叠**的过程下拉区；实时卡片位于输入框上方，
回合结束时移入聊天记录。输入框上方的**待办坞**显示最新计划。输入框初始两行，随内容增长到
`min(40vh, 360px)` 后内部滚动，带 对话/代码 模式切换；代码模式下有可多选的工作流技能选择器，按随笔
持久化为 `pt.noteSkills.<noteId>`；请求体为 `{text, mode, skills?}`。

标题保持简短可读：未填写标题时，从种子（根）或边载荷（子节点）取第一行前 40 个字符，并记录
`titleSource`（`manual|seed|message|default|summary`）；第一条真实用户消息会给仍自动命名的节点一个
临时标题，之后**每个成功回合**宿主都会用一行任务摘要重命名（一次有界模型调用，失败时有确定性兜底；
`naming` NDJSON 帧与 `done.naming` 报告 `llm|fallback|unchanged`）。手动标题永远不会被覆盖；旧版
占位标题会在读取随笔列表/详情时惰性迁移。

在阅读器中选择文本会生成选区 chip 与五个右键动作（写随笔 / 快速标记 / 问 AI / 加入当前随笔 / 以选区
开新随笔）；边载荷与种子在创建时持久化，快速标记不会发送消息。创建时的选区/种子会在**每个回合**以
显式的 `[edge-context]` 块如实注入（UTF-8 字节预算可配置，默认 `0` = 全量；正数预算会按码点安全
截断并附加 `…[truncated N bytes]` 标记）。

**原文访问。** 每个随笔回合还会注入一个 `[article-context]` 块（UTF-8 字节预算可配置，默认 `0` =
全量；正数预算会截断摘录；包含文档标题、页/块数量、本节点的来源块/页/匹配方式、原文与译文摘录，
以及工具提示），由最新的已完成翻译的 ReaderModelV2 生成；未翻译文档不会注入该块。同一篇原文可通过
四个本节点作用域的 agent 工具按需访问——`article_segment`、`article_read`、`article_search`、
`article_outline`——原文未就绪时它们一律返回 `{ok:false, reason:'article-not-ready'}`，而不是抛错。

**多文件输入。** 随笔输入框每个根节点最多上传 20 个文件，通过随笔附件路由写入根会话的
`attachments/` 目录；下一回合注入 `[attachments-context]` 块（UTF-8 字节预算可配置，默认 `0` =
全量；正数预算会截断）。用户消息文本永远不会被改写。逐轮附件与下一节的**持久文件记忆**是两回事：
附件只作用于当前回合，文件记忆在该节点的每个回合都可用。

**引用标记。** 助手文本会被解析为安全的 DOM：普通 http(s)/Markdown 链接在新标签页打开，
`[ev:<id>]` 打开证据条目，`[[block:<blockId>]]` 跳转到该块，`[[file:<path>]]` 打开文件预览，
`[[note:<noteId>]]` 切换到该随笔。

随笔可被关系图删除墓碑化：被墓碑化的随笔默认从列表/树中隐藏（`includeDeleted=1` 可返回），不再接受
新消息（HTTP 409 `note/deleted`），也不接受创建子节点（409 `note/parent-deleted`）；恢复会清除墓碑。
已墓碑的**非根**随笔还可通过关系图的 `purgeNode` 永久移除（见关系图一节）：笔记文件被物理删除，记录从
列表、导出与 backfill 中彻底消失，不会再作为“已删除节点”出现。笔记 JSON 的写入按逻辑笔记串行（原子
tmp+rename，带有限的临时 `EPERM`/`EBUSY`/`EACCES` 重试；不同
笔记仍可并行）。随笔会话只通过宿主原生的 `workspaceController` 归档/取消归档（可逆，可选
`stopActivity`，从不硬删除，会话日志保留）；列表与详情带有派生的 `archived:boolean`，驱动关系图的
“归”徽章。`reader.html` 中旧的按任务随笔界面仍为兼容保留。

<a id="persistent-file-memory"></a>
## 文件记忆

每个随笔节点在工作台随笔面板（输入框上方）都有一个持久**文件记忆**：在这里上传的文件会在该节点的
后续每个回合都可用，与只作用于单条消息的逐轮附件不同。面板显示标题与计数（`n / 100`）、多选上传按钮、
刷新动作、每个条目一个 chip（名称、大小、文本预览、移除）与状态行；点击 chip 打开文本预览（二进制文件
提示改用文件工具并显示路径）。旧 Host 没有该接口时面板显示可读的“文件记忆接口尚未就绪”，禁用控件，且
从不阻塞发送。

**存储与边界。** 文件记忆是普通工作区数据，不是第二个后端。在文档工作区内，每个随笔根目录保存索引与
载荷：

```text
<doc>/notes/<rootId>/file-memory.json              { version: 1, entries: [...] }
<doc>/notes/<rootId>/file-memory/<id>-<name>       每个条目一个载荷文件
```

没有索引的根目录按空处理，仅仅读取随笔不会创建任何文件，因此旧版本文档不受影响。这些文件位于插件
工作区内，从不复制到工作区外。它们的预览与内容会按本节所述注入随笔回合，也就是说上传的文件会作为随笔
上下文发送给你选择的模型路由——除此之外不会为它们发出任何网络请求。

**条目与上限。** 条目包含 `id`（`mem-<uuid>`）、显示名 `name`、`bytes`、`mime`、`sha256`、
`createdAt`/`updatedAt`、可见的随笔 id 与文本 `preview`。每个随笔根最多 **100 个条目**，超出时新条目返回
HTTP 409 `file-memory/limit`，但同名覆盖仍然允许。单文件上限沿用 `maxUploadBytes`（默认 120 MiB，
更大上传返回 413）。同一 note 上传同名文件会原地覆盖该条目（id 不变，`overwritten:true`）；不同 note
可以各自拥有同名条目。名称会被清洗（替换路径分隔符、去掉首尾点与空格、≤120 字符）。文本类文件
（text MIME 与常见文档/源码扩展名）的预览取文件头 32 KiB 解码后截到 **5000 字符**；PDF、图片与其他
二进制预览为空，内容从不解析。写入是原子的（temp+rename，对 Windows 临时共享冲突做有限重试），并按
随笔根串行。

**每回合上下文。** 若某随笔可见至少一个条目，该回合会得到 `[file-memory]` 块，位置在
`[attachments-context]` 之后、证据/会话块之前，每个可见条目一行
（`id | name (size, mime) → 宿主绝对路径 | preview: ≤200 字符`）。它的字节预算就是现有的
`notes.context.attachments` 设置（`0` = 不限制；正数上限截断该块），NDJSON 帧
`{type:'file-memory', bytes, count, truncated}` 报告注入情况。全文不会自动注入，而是通过下面的作用域
工具按需读取。

**本节点作用域工具。** 每个随笔会话注册两个只作用于当前 note 的 agent 作用域工具：
`file_memory_list`（无参数；返回 id/name/bytes/mime/createdAt、≤200 字符预览与宿主路径）与
`file_memory_read {memoryId}`（文本类：最多 64 KiB 文本；二进制：元数据 + 宿主路径，并提示用文件工具
读取）。业务错误以结构化结果返回（`memory-not-found`、`missing-memory-id`、`note-not-found`），从不
抛异常；随笔永远读不到自己不可见的条目。

**子节点继承与引用计数。** 创建子节点时会把父节点的**可见性**赋给新节点——条目的可见 note id 增加
子节点 id，不复制文件——并在第一次图同步之前完成，因此继承条目立即出现。根节点从空开始。继承幂等，
且会跳过子节点已拥有的同名条目。移除条目（`DELETE …?memoryId=`）只从当前 note 解除；最后一个引用移除
时才删除条目与载荷（`deleted:true`），子节点解除时父节点的副本保留（`deleted:false`）。

**图谱数据流。** 节点 workScene 会为每个可见条目追加一个 `{name, bytes, kind:'file-memory'}` 产物；
`file-memory.json` 索引不是产物，同名工作区文件优先，保证产物名唯一。上传、解除与子节点继承都会刷新
图节点，因此 `GET …/graph`、图查询与图上下文的“产物”行都会列出记忆名称，子节点也能看到继承来的条目。
既有 workScene 上限仍然生效（宿主最多 40 个产物 / 4000 名称字符；图存储每个场景最多 20 个产物 /
32 KiB，超出会裁剪并记日志）。

**HTTP 与 health。** `GET …/notes/<noteId>/file-memory` 列出该 note 可见条目（带 `path`），
`POST ?name=` 以原始请求体保存（与附件相同的模式），`DELETE ?memoryId=` 解除；note detail 响应也带
`fileMemory`，而 note 列表保持轻量。`GET /api/health` 发布 `notesApi.fileMemory:true`、
`notesApi.fileMemoryLimit:100` 与静态的 `fileMemoryApi` 描述（路由、方法、上限、预览长度、上下文块、
工具、产物 kind、继承方式）。工作台按当前 note 的可见条目计数，而服务端上限按 root 全部条目计算，
因此 root 已满时可能面板显示不足 100 仍被拒绝。

<a id="document-graph-and-evidence-tree"></a>
## 文档关系图与证据树

**文档关系图（宿主权威）。** `lib/graph.js` 维护 `<doc>/graph/graph.json`、`.bak` 与内容寻址的
`snapshots/<sha256>.json`：节点带 workScene（目标/选区/产物/上次结果）与
`snapshotSignature`/`snapshotIds`；边携带父/子快照、创建时打算传给子节点的载荷、附加的单行
`label`（≤200 码点，默认 `''`）、写入前后 workScene、transition 与校验和。父子/分支边保持无环
（引用边可以成环）。

删除/移除/改父都是**墓碑**，从不物理删除：`removeNode {confirm:true, policy:'refuse'|'cascade'|'prune',
keep?[]}`（有可见子节点时若未显式选择 cascade/prune 会以 `graph/node-has-children` 拒绝）、
`restoreNode {includeDescendants?}`、`removeEdge`、`reparentNode`、`updateEdge {edgeId,label}`；
`addEdge` 与随笔创建可直接带 `label`。唯一例外是 `purgeNode {confirm:true}`：它永久移除**已墓碑的
非根**节点及其全部关联边（结构边与 reference/embed 一样），并通过注入的 `notePurge` 钩子删除对应
笔记文件；审计日志仍保留历史，但该节点不会再被列出、导出、恢复或被 backfill 复活；根节点会被拒绝
（`graph/purge-root-unsupported`）。统一的可见性规则默认从所有读取/界面路径隐藏墓碑
（`includeDeleted=1` 可返回）。`GET …/graph` / `GET …/graph/export`（以及 GraphPatch 写入）会幂等
补齐缺失的节点/边——已存在的节点是权威，收敛后的图不会被重写。

每次成功的用户/agent 图变更都会先写入**审计意图**（每个操作一行 JSON，追加到
`<doc>/graph/audit.jsonl`），然后才保存 `graph.json`；审计写失败会以 HTTP 503
`graph/audit-unavailable` 中止整个补丁（零变更），保存失败会追加尽力而为的 `audit/rollback` 记录并
重抛，只有提交成功后才返回 `auditId`。日志在 2 MiB 时轮转，保留最新 3 段。快照按内容签名复用，每次
图写入前会回收未引用的快照（每节点最新 8 个、总计 ≤600 条）。随笔会话会收到 `[graph-context]`
父链（≤4 层；含头部与分隔符的 UTF-8 字节上限可配置，默认 `0` = 不限制），且只能通过 agent 作用域的
`graph_patch`/`graph_query` 工具提交符合 schema 的 **GraphPatch**；agent 只能修改自己的子树
（403 `graph/forbidden`）。关系图界面（工作台**图** tab 与弹出的 `assets/graph-window.html` 中的
`assets/graph-view.js`；`assets/graph-console.js` 是弹窗/控制台外壳）只是这些路由的客户端，不是
第二个状态后端。随笔面板不再并列展示图谱：图 tab 与弹出窗口是仅有的两个图谱视图，二者通过宿主数据与
`pt-paper-graph` BroadcastChannel 对齐。

**进程级图谱界面偏好。** `GET/PUT /paper-translator/api/graph-ui-prefs` 暴露
`{skipDeleteConfirm:boolean}`：删除弹窗提供“本次启动不再提示”，勾选且删除成功后，本次插件进程内后续
删除叶子节点不再弹窗。该值只存在宿主内存（不落盘、不用 `localStorage`），插件重载/DSH 重启即失效；
删除 `reason` 在 API 层始终是可选的。

**公开证据树（文档级、内容寻址）。** `lib/evidence.js` 维护 `<doc>/evidence/tree.json`、`.bak` 与
内容寻址的 `blobs/<sha256>`，由同一文档的所有随笔共享：条目（`ev_<hash16>`）包含
kind quote/file/web/note/derived/image、来源、标签、refs（证据→证据，允许成环）与 links
（证据↔随笔）；相同载荷幂等，二进制/图片载荷以 base64 读回。宿主注入 `[evidence-context]` 列表
（≤8 条），并在回合结束后把助手回复中的 `[ev:<id>]` 引用解析成 NDJSON `citations {known,unknown}`
事件；工作台 证据 标签页提供搜索、“从选区添加”、JSON 导出、列表/详情与可点击引用。随笔 agent 只能
通过 agent 作用域的 `evidence_add`/`evidence_query`/`evidence_link` 工具写入；证据树按文档隔离。

<a id="runtime-skill-dock"></a>
## 运行时技能坞

可编辑的唯一真源是插件自己的运行时存储 `<stateRoot>/skills/skills.json`（原子写、`.bak`、串行写）；
随包 `skills/` 目录只是只读的首次运行种子，从不写回。技能分作用域层级：`base` 技能注入每个随笔回合；
`workflow` 技能只在随笔输入框处于代码模式时注入，此时每回合可通过 `skills[]` 选择**一组**——省略 =
所有启用的工作流技能（auto），`[]` = 不使用工作流技能（base 仍注入），显式列表 = 只注入这些 id
（去重、最多 20 个）。注入顺序确定（先 order 再 id），且**全文注入、无字符/token 预算、不截断**；
实际注入的块由 `skill-context` NDJSON 事件（以及预览 API）报告。工作台 技能 标签页可列出/编辑/创建/
删除/启用技能、恢复缺失的内置技能，并展示与真实注入一致的全文预览。存储上限（≤200 个技能、内容
≤200000 字符、≤32 个 ≤40000 字符的引用、序列化 ≤8 MiB）只是磁盘安全上限。技能不会进入 Harness 全局
技能目录，翻译流水线也从不加载它们。

<a id="model-settings-and-api-keys"></a>
## 模型设置与 API Key

侧边栏**模型**页（顺序：素材库 / 翻译选项 / 任务与队列 / **模型** / 技能坞 / 环境）是插件自身模型配置的
图形入口；同样的值也可通过 HTTP API 读写，磁盘文件为
`<workspace>/.dsh-paper-translator/model-config.json`。

**翻译模型** —— 服务商（含“跟随 DSH 默认”）、模型（随服务商变化）、推理档位（默认/Low/High/Max，
存为 `''/low/high/max`；`''` 跟随 DSH 默认）、批处理字符数（`0–1000000`，默认 `0` = 不限制）、
批块数（`0–1000`，默认 `0` = 不限制）、并发数（`1–32`，默认 `8`；这是并行度设置，不是预算），以及
可折叠的分阶段推理档位覆盖：`glossary`、`translate`、`equation`、`qa`（同样四档；空 = 跟随基线）。

**随笔助手模型** —— 服务商/模型/推理档位（空 = 跟随 DSH 默认模型选择）、四项 UTF-8 字节上下文预算
（`graph`/`edge`/`article`/`attachments` 默认全为 `0` = 全量注入；正数 `1–1000000` 为该块上限）以及
回合超时（`0–1440` 分钟，默认 `0` = 不设超时，只能手动停止）。选择随笔模型会同时更新 DSH 默认模型
选择（平台行为，面板中有提示）。

**0 表示不限制。** 所有预算都接受 `0` 并视为“不设上限”（不是“关闭”）；正数才是显式上限。面板为每项
预算提供“不限制”复选框（勾选 = `0`），以及一键填入有界值的“充分大预设”按钮：批处理字符 `60000` /
块数 `100` / 并发 `8`；上下文 `200000` / `200000` / `200000` / `100000` 字节；回合超时 `120` 分钟。
`concurrency` 是唯一没有“不限制”模式的选项。推理档位固定为 默认/Low/High/Max——不再提供 `off`
（旧文件中的 `off`/`default` 会归一化为空的“默认”档，`off` 迁移时写 warning）——且**未实现多智能体
协作**：面板没有 agent 团队控件，翻译/随笔链路都使用配置的单一路由。`GET /api/models` 以 `limits`
发布同样的范围，并附带 `reasoningEfforts` 与 `presets`；health/report JSON 对“不限制”一律输出 `0`，
绝不出现 `Infinity`/`NaN`。

**API Key** —— 服务商下拉框带状态徽标（已配置 / 未配置 / 来源 / 不可写 / 无需 Key）、`password`
输入框、保存与清除。Key 通过宿主凭据服务写入，从不写日志、不回显；`deepseek-account` 无需 Key。
若服务商没有声明凭据引用，保存会返回 `400 models/no-api-key-ref`，此时应在 DSH 的模型设置里配置。

**存储与生效。** 设置由服务端归一化并校验，原子写盘，且无需重载插件即可生效：批处理/并发用于下一次
翻译，上下文预算与回合超时用于下一回合随笔。缺失字段填入文档化的默认值（`0`/`0`/`8`、上下文全
`0`、超时 `0`）；越界值逐字段报错并回退默认。仍完全保留旧默认预算（6000/8/5、5000/4000/2200/1200、
10 分钟）且未配置任何模型路由的文件，会在加载时升级为新的“不限制”默认值；用户调过的任何值都会保留，
而旧版本中表示“不注入”的 `0` 现在表示“不设上限地注入”。provider/model/推理档位为空时继续跟随
DSH 默认路由。

**校验。** 非空 provider 必须存在于实时模型目录，model 必须属于该 provider；固定四档内的
`reasoningEffort` 一律可保存，不再要求模型声明过该档位（模型自报档位仅作提示）；有 model 无
provider（或有推理档位无 model）会被拒绝。模型目录不可用时，若设置中保留了非空 provider/model，
保存会被拒绝，直到目录恢复（通常几秒后）；若没有保存任何模型路由，纯数值修改可以保存。手动编辑文件
写入未知 id 仍能加载（纯归一化不查询目录），但下一次保存会校验。

**本版本限制。** 没有连通性测试（`POST /models/test` 未实现）：配置好的路由会在第一次真实翻译或随笔
回合中被使用，不可用的路由通过正常的任务/随笔错误路径暴露。该面板随本插件版本提供；在仍运行旧插件构建
的 Host 上（模型 API 返回 `404`/`405`/`501`）会显示可读的“未启用”状态，且不影响其他标签页。

## 架构

```
Console (client.js)                          Host (index.js)
───────────────────                          ────────────────
sidebar.panellist ──opens──▶ main slot       tool: paper_translate
  app shell: topbar / in-page paper viewer   HTTP API + cookie/token auth
  bookmark sidebar: library / translate      serial job queue + batch records
  options / jobs+queue / models / skills /   material library (lib/library.js)
  env                                        document workspace (lib/workspace.js)
        │                                    reader model v2 (lib/document.js)
        │                                    alignment v2 + compat compare v3 (lib/compare.js)
        │                                    note store (lib/notes-store.js)
        │                                    note sessions (lib/note-sessions.js)
        │                                    note graph (lib/graph.js)
        │                                    article index + tools (lib/article.js, lib/note-article-tools.js)
        │                                    post-turn naming (lib/note-naming.js)
        │                                    evidence tree (lib/evidence.js)
        │                                    runtime skills (lib/skill-store.js + lib/skills.js)
        │                                    model settings (lib/model-settings.js)
        │                                    health defaults / duplicate-job guard
        │                                    viewer-state cache (lib/viewer-state.js)
        │                                    active view: process-local current-paper pointer (memory only)
        │  BroadcastChannel('paper-translator') invalidation {kind,at} (console ⇄ workbench)
        ▼                                             │
  Workbench window (system browser / popup)           │
  flex column: bar 46 / notice / main / status 24     │
  topbar: compare / zoom / sidebar                    │
  dual-pane structured reader (doc-reader.js) / files │
  right sidebar: 文件 | 随笔(chat+graph) | 图 | 证据 | 技能
        │                                             │
        └─────────────── fetch /api/* ────────────────┤
                                                      │
                   ┌─────────────────┬────────────────┼──────────────┬────────────────┐
                   ▼                 ▼                ▼              ▼                ▼
          python/extract_paper   lib/llm.js   lib/alignment.js  python/render_paper  reader.html
          (PyMuPDF geometry)     glossary +   sentence alignment (HTML/print/MD)   (fallback)
                                 translation        │                 │
                                                    ▼                 ▼
                                              alignment.json   headless Chromium
                                              alignment-v2.json --print-to-pdf → translated.pdf
                        extraction style + translations + manifest → lib/document.js
                                              → ReaderModelV2 (/reader) → doc-reader.js dual panes
          native crops → assets/locked + assets/manifest.json; renderer inserts originals by index
          finished jobs → translated.pdf/html/md copied into <doc>/output/ (complete outputs only)
          note nodes → real DSH sessions (session/event → NDJSON; transcript from session logs)
          note context → [article-context] + 4 scope-local article_* tools
          note attachments → <doc>/notes/<rootId>/attachments/ + [attachments-context]
          note file memory → <doc>/notes/<rootId>/file-memory.json + file-memory/ + [file-memory]
          post-turn naming → one-line node title (titleSource summary) + empty parent-edge label
          notes graph UI → assets/graph-view.js in the 图 tab; assets/graph-window.html popup
          skill injection → runtime skill store; base every turn / workflow in code mode (full text)
          active view → console writes GET/PUT /api/active-view; workbench follows read-only
          document graph → <doc>/graph/graph.json + snapshots; note agents submit GraphPatches only
          evidence tree → <doc>/evidence/tree.json + blobs; note agents submit evidence tools only
```

- 客户端 bundle 是纯 JS module-loader 工厂：无构建步骤、不重复打包 React。它渲染控制台 app shell
  （顶栏、页内论文阅读器、可折叠书签侧栏），并负责打开窗口的辅助函数。`isDesktopShell()` 检测 DSH
  Electron 外壳（`Electron/` UA 或 `window.dshDesktop`）；`openStandalone()` 在桌面端**只发起一次**
  `window.open`，把外壳返回的 null 视为成功；网页配置只尝试一次命名弹窗，仅在被拦截时回退到页内。
  控制台是进程内活动视图的唯一写入者。
- 宿主 bundle 只使用 Node 内置模块加 Cordis 服务（`tools`、`web`、`llm`、`subprocess`、`webServer`、
  可选 `connection`、`credentials`），因此可作为普通 profile bundle 安装。
- 工作台窗口是宿主提供的静态页，自身不保存任何真相：文档、任务、阅读数据与工作区文件都来自 `/api/*`；
  窗口几何、对照/缩放与侧栏宽度写入宿主的 **viewer-state 缓存**（UI 偏好存储）。它显示哪篇论文由进程内
  **活动视图**决定（`GET /api/active-view`，仅内存，`persistent:false`）：工作台启动时读取、可见时
  轮询、在 `view` 提示与聚焦时复查，且从不写入。
- 跨窗口一致性只是失效通知：两个窗口在变更后通过 `BroadcastChannel('paper-translator')` 广播
  `{kind,at}`，接收方重新读取宿主快照；`storage`/`focus`/`visibilitychange` 是回退，1.5s/8s 轮询是
  最后手段。
- `POST /api/jobs` 对每个文档幂等：同一 docId 或解析出的来源路径已有排队/运行中任务时返回 HTTP 409
  与 `existingJobId`；已结束任务允许重新创建，批次恢复不受影响。
- 素材库与插件状态目录共享，但是**独立的查看后端**：它从不创建或修改任务，文档↔任务关联是只读 join。
  只有最终交付物会聚合进 `output/`；按块的任务产物留在任务目录。
- 阅读模型由宿主生成：`lib/compare.js` 产出确定性对齐 v2，`lib/document.js` 把提取（每块样式）、
  译文、素材清单与对齐 v2 组合成 **ReaderModelV2**。宿主只返回纯文本/素材 URL/LaTeX，从不返回 HTML，
  也从不重新切分句子；没有每块样式的旧任务会得到确定性回退，其对齐在首次 `/reader` 请求时惰性构建并
  持久化。旧的 `compare-model` v3 端点仅为兼容保留，界面已不再使用。
- 随笔是文档级的：`lib/notes-store.js` 在 `<doc>/notes/<rootId>/` 下保存根/节点/边/种子；
  `lib/note-sessions.js` 为每个节点支撑一个独立的真实 DSH 会话（cwd = 根目录、审批固定 `never`、
  官方 resume）。宿主以规范化 NDJSON 推流，并通过宿主 `state()`/`events()` API 从权威会话日志派生
  对话记录。
- 随笔文件记忆同样由宿主权威：`lib/file-memory.js` 为每个随笔根保存一份索引与载荷，按 root 串行写入，
  支撑工作台面板、`[file-memory]` 上下文块、两个作用域工具与 `kind:'file-memory'` 的 workScene
  产物。继承只给已有条目增加可见 note id，从不复制文件。
- 运行时技能存储由宿主权威（`lib/skill-store.js`）；随包 `skills/` 是只读首次运行种子。公开证据树
  同样由宿主权威（`lib/evidence.js`）。
- 文档关系图由宿主权威（`lib/graph.js`）：墓碑、审计先于保存、幂等补齐、内容寻址快照与 GC，以及
  agent 作用域的 GraphPatch（agent 只能写自己的子树；结构边要求两端都在子树内，`reference` 可跨）。
- KaTeX（0.16.22）内置于 `assets/katex/`；每个任务获得一份本地副本，使 `file://` 打印 HTML 自包含。

## HTTP API 一览

所有路由都在 `/paper-translator/api/` 下。自 1.14.3 起，路由声明 DSH 0.4 的 `WebRoute.auth` 策略：
Harness 内页面（Web 与 Desktop 的 `dsh-app://` 外壳）由 DSH carrier 准入的 Peer 认证，不再依赖页面
token 或 loopback 启发式，DSH 升级后不再复发。系统浏览器中的独立工作台每次点击都通过
`POST /api/workbench/launch`（仅接受 Peer、token 请求头或旧 carrier 的 `connection.admit`，不接受工作台
cookie 或 query token）获取带一次性、60 秒 `launch` nonce 的地址；
请求 `workbench.html` 时兑换为 HttpOnly、`SameSite=Strict` 的会话 cookie（12 小时，插件重载即吊销）。
`/api/health` 不再返回任何 token。`?token=` 是独立的只读文件链接凭据，只在 `GET/HEAD /api/file` 与
`/api/library/documents/<id>/file` 上有效。API token 在每次插件重载时轮换（已打开的工作台会提示从
Harness 插件重新打开）。跨站请求返回 403，缺少认证返回 401。`[ev:]`/`[[…]]` 标记与注入的上下文块见
[引用与上下文标记](#引用与上下文标记)。

| 领域 | 端点 |
|---|---|
| health | `GET /api/health` —— `version`（插件版本，当前 `1.14.3`）、`codegen`（宿主持久化重载探针，当前 `v1.25.0-toc-purge-ui-sync`）、`origin`、`workbenchLaunch`（`apiVersion:1`、`nonceTtlMs`、`sessionTtlMs`，不含 token）、`viewerState`、`activeView`、`workspaceApi`、`docsRoot`、`notesApi`（`version:2`、`docScoped`、`sessions`、`approval:'never'`、`agentPreset:'standard'`、`attachmentLimit:20`、`fileMemory`、`fileMemoryLimit:100`、`model`、`modelConfigurable`、`contextBudgets`、`turnTimeoutMinutes`）、`modelsApi`（`version:1`、`configurable`、`configFile`、`translation`、`notes`——不限制的预算打印 `0`——、`catalog:{available,providers,models}`、`apiKeys:{supported,providers}`、`noteModel:{configured,applied}`）、`fileMemoryApi`（路由/方法/上限/预览/上下文块/工具/产物 kind/继承方式）、`articleApi`、`graphApi`、`evidenceApi`、`fileGateway`、`sessionApi`、`notesSkills`、`defaults`、`equationRepairModes`、`qualityGate`、`glossaryApi`、`visionPipeline`、`stageReasoning`、`toolTimeoutMs` |
| 模型设置 | `GET /api/models` → `{ok,version:1,settings,effective,catalog,providers,limits,reasoningEfforts,presets}`；`PUT /api/models` body `{translation?,notes?}` → 同样的报告 + `changed`（400 带 `errors[]`）；`POST /api/models/reset`；`POST /api/models/api-key` body `{provider,apiKey}`；`DELETE /api/models/api-key?provider=` —— 见[模型设置与 API Key](#模型设置与-api-key) |
| 技能（运行时存储） | `GET/POST /api/skills`；`GET/PATCH/DELETE /api/skills/<id>`；`POST /api/skills/preview`（`{mode, skill?, skills?}`，与真实注入相同的上下文构建器；全文、`budget.maxChars:0` = 无上限）；`POST /api/skills/restore` |
| 输入 | `GET /api/pdfs`；`POST /api/upload?name=` |
| 任务 | `GET/POST /api/jobs`；`GET /api/jobs/<id>`；`POST /api/jobs/<id>/cancel`；`DELETE /api/jobs/<id>`（仅已结束任务；排队/运行中 → 409 需先取消；删除记录与任务目录，保留文档工作区产物）。`POST /api/jobs` 接受工作区相对 `path` **或**素材库 `docId`（docId 优先），以及 `targetLang`、`maxTerms`（0 = 模型决定）、`translateReferences` 与按任务的 `equationRepair`/`qaMode`/`reasoningEffort`/`inlineReasoningEffort` 覆盖；同文档/同来源重复 → 409 `existingJobId` |
| 阅读数据 | `GET /api/jobs/<id>/reader`（**ReaderModelV2**，`version:2`；旧任务惰性构建/持久化对齐 v2；未知任务 404，无提取/无译文 409；纯数据、无 HTML）；`GET /api/jobs/<id>/alignment` |
| 对照（旧版） | `GET /api/jobs/<id>/compare-model`（v3 / `rowLevel:"sentence"`，为兼容保留）；`GET /api/jobs/<id>/alignment-v2`（v2，生成器 `compare-v2.4`） |
| 文档随笔（真实会话） | `GET/POST /api/library/documents/<docId>/notes`（`includeDeleted=0\|1`）；`GET …/notes/<noteId>`（列表 + 详情；详情还带 `attachments`、`fileMemory` 与附加的 `edgeInjection` 元数据；每条记录都带派生的 `archived:boolean`）；`POST …/notes/<noteId>/messages`（body `{text, mode?:'chat'\|'code', skills?: string[], skill?}`；NDJSON；并发回合 → 409 JSON；mode/技能非法 → 400；墓碑化随笔 → 409 `note/deleted`；配置的回合超时（模型页，`0` = 无超时）先发 `error` 帧再取消）；`POST …/notes/<noteId>/stop`；`GET/POST/DELETE …/notes/<noteId>/attachments`（`POST ?name=<urlencoded>` 原始字节 ≤ `maxUploadBytes`，每根节点 ≤20 个 → 409 `note/attachment-limit`）；`GET/POST/DELETE …/notes/<noteId>/file-memory`（`GET` 返回带 `path` 的可见条目；`POST ?name=<urlencoded>` 原始字节 ≤ `maxUploadBytes`，每 root ≤100 条 → 409 `file-memory/limit`，同名原地覆盖；`DELETE ?memoryId=` 解除，最后一个引用移除时删除载荷；每次成功变更都会刷新图节点）；`GET …/notes/<noteId>/session`（`archived:true\|false\|null`）；归档/取消归档通过宿主原生 workspace controller |
| 文档原文（只读） | `GET /api/library/documents/<docId>/article`（大纲 + `apiVersion:1`；未翻译 → `article:null` + `reason:'article-not-ready'`）；`GET …/article/outline`；`GET …/article/segment?noteId=`（本节点的种子解析切片 + 实际注入的 `[article-context]`；`noteId` 必填 → 400）。只读，从不返回整块正文 |
| 文档关系图（宿主权威） | `GET …/graph`（幂等补齐 + 摘要）；`GET …/graph/nodes/<noteId>?includeDeleted=0\|1`（默认墓碑 404；`context` 是父链，仅在设置正数图预算时按字节上限截断）；`GET …/graph/edges/<edgeId>`（默认 removed/dangling 404；含 `label`）；`GET …/graph/audit?limit=&before=&nodeId=`；`POST …/graph/auto-label`（`{edgeId}` → 一次有界模型调用，失败保留空标签）；`POST …/graph/patches` 与 `POST …/graph`（符合 schema 的 GraphPatch：`setWorkScene` / `updateNode` / `takeSnapshot` / `addEdge` / `addReference` / `updateEdge` / `removeNode` / `restoreNode` / `removeEdge` / `reparentNode` / `purgeNode`；除“对已墓碑非根节点的永久移除 `purgeNode`”外均为墓碑语义、审计先于保存、响应含 `auditId`/`auditIds`） |
| 文档证据树（宿主权威） | `GET/POST …/evidence`（摘要 / 添加 text·path·base64；内容寻址且幂等）；`GET …/evidence/<evidenceId>`（条目 + blob utf8/base64）；`GET …/evidence/query?id=&query=&tags=&kind=&noteId=`；`POST …/evidence/links`；`GET …/evidence/export` |
| 旧版任务随笔 | `GET/POST /api/jobs/<id>/notes`；`GET/PATCH/DELETE /api/jobs/<id>/notes/<noteId>`；`POST /api/jobs/<id>/notes/<noteId>/chat`（NDJSON；仅 `reader.html` 兜底界面） |
| 批次 | `GET/POST /api/batches`；`GET /api/batches/<id>`；`POST /api/batches/<id>/cancel`；`POST /api/batches/<id>/resume` |
| 素材库 | `GET /api/library`；`POST /api/library/folders`；`PATCH/DELETE /api/library/folders/<id>`；`POST /api/library/documents?name=&folderId=`（pdf/docx）；`POST /api/library/import`；`GET/PATCH/DELETE /api/library/documents/<id>`（DELETE `?workspace=1` 为两级删除）；`GET/HEAD …/file`；`GET/HEAD …/preview` |
| 文档工作区文件 | `GET/POST/DELETE …/files`；`POST …/files/mkdir`；`GET/HEAD …/files/content`（Range/HEAD/下载）；`GET/HEAD …/files/preview`（Office→PDF）。修改 `notes/`/`graph/`/`evidence/` 需要一次性审批：`POST …/file-approvals`（`{op,path,recursive?,bytes?}`）→ 用 `POST …/file-approvals/<approvalId>/approve\|deny` 批准/拒绝 → 带 `X-PT-Approval`（或 `?approval=`）重放；未批准 → 409 `approval-required` 且无副作用（批准→消费窗口 60s，待处理 TTL 5min，每文档 ≤20 个待处理） |
| 设置 | `GET/PUT /api/settings`（新文档工作区使用的 `docsRoot`） |
| 工作台 / viewer 状态 | `GET/PUT /api/viewer-state`（按文档的窗口几何 + 阅读器开关；UI 偏好缓存） |
| 活动视图（进程内） | `GET /api/active-view` → `{ok,apiVersion:1,persistent:false,rev,view:{docId,jobId,at}\|null,updatedAt}`；`PUT /api/active-view` body ≤4 KiB `{docId?,jobId?}`（null/空清除，`rev` 递增，不广播）。仅内存；控制台是唯一写入者 |
| 环境 | `GET /api/env`（自检报告）；`POST /api/env/settings`；`POST /api/env/install`、`GET /api/env/install`、`POST /api/env/install/cancel` |
| 文件 / 静态资源 | `GET /api/file?job=&name=`；`/paper-translator/assets/*`（`workbench.html`、`reader.html`、`graph-window.html`、`doc-reader.js`/`.css`、`compare.js`/`.css`、`graph-view.js`/`.css`、`graph-console.js`、`graph-window.js`、`notes-refs.js`、`skill-picker.js`/`.css`、内置 `assets/katex/`）；HTML 入口 `no-store`，其他资源缓存 24h —— 修改任何资源时同步更新 HTML 的 `?v=` 查询参数 |
| 实验 / 诊断 | `POST /api/vision-probe`（只读诊断探针；正常流水线自己执行视觉公式重建与页面质检阶段，从不依赖该路由） |

面向 agent 的 `paper_translate` 工具暴露同样的任务选项（`path`、`target_lang`、`max_terms`、
`translate_references`、`equation_repair`、`qa_mode`、`reasoning_effort`）。

## 配置

bundle patch 只插入一行；在 profile patch 里编辑 `config` 即可调整：

```yaml
- insert:
    - id: paper-translator
      name: '@page996/dsh-paper-translator'
      config:
        targetLang: zh-CN        # 默认目标语言
        maxTerms: 0              # 0 = 模型决定关键术语数量（4-64 为软上限）
        equationRepair: vision   # vision = 页面裁图重建 + 确定性兜底（默认）
                                 # all = 别名；auto = 确定性结果可用时省调用；text = 旧版实验
        qaMode: full             # 质量门禁视觉检查：full | sample | off
        reasoningEffort: ''      # '' = 适配器默认；bundle/任务级覆盖：off|low|high|max
        inlineReasoningEffort: low  # 行内公式修复阶段预算
        translateReferences: false  # 是否翻译参考文献列表
        provider: ''             # 空 = 使用默认模型选择
        model: ''
        # workspaceDir/pythonPath/chromePath: '' = 自动探测（见 docs/ENVIRONMENT.md）
        workspaceDir: ''
        pythonPath: ''
        chromePath: ''
        pythonEnvDir: ''         # '' = <workspaceDir>/.dsh-paper-translator/python-env
        pipMirror: ''            # 备用 PyPI 索引，如 https://pypi.tuna.tsinghua.edu.cn/simple
        jobsDir: .dsh-paper-translator
```

`workspaceDir` 是 PDF、任务产物与素材库所在位置。它是可选的：为空时插件使用会话工作目录；需要把数据
放在别处的 profile 在自己的 `cordis.patch.yml` 中固定这一个值（bundle 本身不含任何本机路径）。它解析出
的目录是**唯一**源根：`POST /api/jobs` 把 `path`（绝对或相对）解析到工作区，并拒绝工作区外的路径，因此
源 PDF 始终是工作区文件。`workspaceDir` 为空只改变工作区如何被探测，不改变可读取的范围。

环境相关键全部可选且默认为空——由宿主按机器探测（见 [ENVIRONMENT.md](ENVIRONMENT.md)）：

- `pythonPath`：要使用的 Python 3 解释器。空 = 从 `py`/`python`/`python3`、`PATH` 与平台常见安装位置
  探测，最后回退到插件自己的环境。
- `chromePath`：用于无头打印 PDF 的 Chrome/Edge/Chromium。空 = 从常见位置与 `PATH` 命令名探测；
  完全没有浏览器时只产出 HTML + Markdown。
- `pythonEnvDir`：插件私有虚拟环境目录。空 = `<workspaceDir>/.dsh-paper-translator/python-env`。
  **环境** 标签页可以创建它并只安装缺失的包。
- `pipMirror`：备用 PyPI 索引。

其他默认值：`maxUploadBytes` 120 MiB（上传/导入输入上限，素材库与文档工作区上传同样适用）、
`toolTimeoutMs` 60 分钟（工具截止时间，可配 1 分钟–6 小时）、`keepJobs` 40（启动时加载的历史任务数）。

`equationRepair`：`vision`（默认）用视觉模型从页面裁图重建每个行间公式；`all` 是同一条视觉路径的
兼容别名；`auto` 仅在确定性提取器 LaTeX 通过 KaTeX 校验、结构干净且提取置信度 >= 0.9 时跳过模型；
`text` 是显式的旧版文本重建实验。所有模式都可按任务覆盖，配置默认值保持 `vision`。

`qaMode`：`full`（默认）用视觉模型检查每个渲染页（每请求 4 页，页面 PNG 由
`python/pages_to_png.py` 生成），`sample` 检查首页/中间页/末页加确定性失败项，`off` 只保留确定性
检查。可按任务覆盖。

`maxTerms`：`0`（默认）表示由模型决定论文需要多少关键术语；4–64 的正值只是为兼容保留的软上限。每个
术语恰好消耗一次 `web.search` 查询。

`reasoningEffort` 控制插件 LLM 调用（词表、翻译、行间公式修复）的推理预算，`''` 保持适配器默认。这是
bundle/任务级取值，与模型页是两个面：模型页只提供固定的 默认/Low/High/Max 四档，而直接的 bundle/任务
级覆盖仍可传入 catalog 明确声明的 `off`。
`inlineReasoningEffort`（默认 `low`）是大量短行内修复请求的专项预算；行间公式重建仍使用任务级预算。
实际生效的分阶段预算通过 `GET /api/health` 的 `stageReasoning` 暴露。

**运行时设置与 bundle 配置。** 文档工作区根目录（`docsRoot`，默认 `<stateDir>/library/docs`）与模型
配置都是运行时设置，不是 bundle 配置：`GET/PUT /api/settings` 把 `docsRoot` 存到
`<stateDir>/settings.json`，模型页把设置存到 `<stateDir>/model-config.json`。修改 `docsRoot` 只影响
之后上传/导入的文档——已有文档保留已记录的工作区，旧根目录保留在 `docsRootHistory` 中。路径必须位于
工作区内，且不得与 `jobs`/`uploads`/`library/files` 交叠（任一方向都不允许）。

Word/Office 预览在周围组合提供 Harness `officeToPdf` 服务时使用该服务；缺失时预览路由返回 `503`，
窗口回退为下载/外部打开；Word 文档始终只是只读预览（在外部编辑后刷新）。

## 数据目录结构

- **任务文件**：`<workspace>/.dsh-paper-translator/jobs/<job-id>/` —— `job.json`（公开快照）、
  `extraction.json`（含每块阅读样式与 `source.bodySize`/`bodyLeading`）、`assets/`（锁定裁图 +
  清单）、`translations.json`、`alignment.json`、`alignment-v2.json`、`vision-equations.json`、
  `qa-report.json`、`page-images/`、`translated.html`、`translated.print.html`、`translated.md`、
  `translated.pdf`、`render-meta.json` 与 `notes.json`。批次持久化在 `<jobsDir>/batches/`。
- **素材库**：`<workspace>/.dsh-paper-translator/library/`（`library.json` + `files/` 上传文件）。
- **文档工作区**：`<docsRoot>/<docId>/`（默认 docsRoot
  `<workspace>/.dsh-paper-translator/library/docs`）：`source/`、`work/`、`output/`（从已完成任务
  聚合的完整产物）、`notes/<rootId>/`（`root.json` + `nodes/*.json` + `attachments/`，以及持久文件
  记忆的 `file-memory.json` + `file-memory/<id>-<name>`）、`graph/`
  （`graph.json` + `.bak` + `snapshots/<sha256>.json` + `audit.jsonl`）、`evidence/`（`tree.json` +
  `.bak` + 内容寻址的 `blobs/<sha256>`）。
- **随笔会话**：每个随笔节点的对话保存在宿主会话日志（`~/.dsh/sessions/…`，权威对话记录，通过宿主
  `state()`/`events()` 历史 API 读取）；笔记 JSON 只存元数据/边/种子与 `title`/`titleSource` 以及可选的
  墓碑字段。
- **运行时技能存储**：`<workspace>/.dsh-paper-translator/skills/skills.json`（+ `.bak`）；随包
  `skills/` 目录是只读首次运行种子。
- **Office 预览缓存**：`<stateRoot>/library/previews/`（素材库来源）与 `<doc>/output/preview/`
  （工作区文件）。
- **查看器偏好**：`<workspace>/.dsh-paper-translator/viewer-state.json`（工作台窗口几何与阅读器开关；
  是 UI 缓存，不是文档/任务真相）。当前论文**不**存在这里：它位于宿主进程内内存的活动视图
  （`GET/PUT /api/active-view`，不持久化，插件重载/进程退出即清空）。
- **浏览器本地 UI 偏好**：`pt.translateOpts`（共享翻译选项）、`pt.sidebar.open/tab/width`（控制台
  侧栏）、`pt.splitRatio`（控制台阅读器分栏）、`pt.compareSplit`（工作台阅读器分隔条）、
  `pt.readerSplit`（`reader.html` 分隔条）、`pt.wbSidebarCollapsed`（工作台侧栏）、
  `pt.notesGraphWidth`/`pt.notesGraphCollapsed`（随笔图面板）、`pt.notesGraphConsole`（图视图
  fit/zoom）、`pt.focusMode`、`pt.compareOn`、`pt.noteMode.<id>`、`pt.noteSkills.<id>`、
  `paper-translator-ui-lang`；它们都不承载业务状态。

## 任务产物与可观测性

每个任务都会记录：

- `result.verification` —— 对任务产物与最终 PDF 的自动只读契约检查（`extraction` / `job` /
  `render`）；失败只是警告，从不改变任务状态。
- `result.timings` —— `extract / glossary / translate / equationRepair / render / chromium / qa /
  verification / overhead / total`，单位毫秒。
- `result.usage` —— 分阶段 token 统计与 `emptyOutputRetries`（主要的无效重试信号）。
- `result.quality` / `result.qualityGate` —— 完整与紧凑质量门禁报告，以及 `htmlReady`、`qaMode`、
  `equationMode`、`untranslatedIds`；`result.formulaRepair.image_fallback` 统计最后手段的裁图数量。

可读性只看完成状态：`publicJob.translationReady` / `compareReady` / `readerReady` 仅在任务为
`completed`、最终对齐已写入、`translated.html` 存在且不是渲染兜底、质量门禁不是 `blocked` 时为真；
运行中的任务绝不发布 ready 标记。`publicJob.phase` 取值为
`queued|extract|glossary|translate|inline|equation|render|qa|done|failed`。批次是串行任务的命名分组，
带聚合进度、验证结论与用量；记录持久化在 `<jobsDir>/batches/`，重启后可取消或恢复。

当任务关联了素材库文档（`docId`）时，宿主会在任务标记完成前把**完整交付物**聚合进该文档的工作区：
`translated.pdf/html/md` 复制到 `<doc>/output/`（内容相同则按 sha256 跳过），写入
`output/job-<jobId>.json` 记录，摘要落在 `job.result.outputAggregation`。按块产物留在任务目录；聚合
失败只记日志，从不改变任务状态。

随笔是文档级的，与任务产物分离：每个随笔根/子节点是 `<doc>/notes/<rootId>/` 下的 JSON 元数据记录，
其对话是真实 DSH 会话。文档关系图位于 `<doc>/graph/`，公开证据树位于 `<doc>/evidence/`；两者都由
宿主权威（随笔 agent 只提交 GraphPatch / 证据工具）。成功回合后宿主可能更新节点标题
（`titleSource:'summary'`）并填充空的父边标签——两者都通过 NDJSON `naming` 帧与 `done.naming`
报告。任务作用域随笔路由上的旧版 `notes.json` 仅为 `reader.html` 兜底界面保留。

## 契约与边界

- **唯一真源** —— 宿主拥有任务、文件、阅读数据、随笔、聊天、素材库、文档关系图与公开证据树。客户端/
  阅读器只访问 `/paper-translator/api/` 与静态资源，从不读取任务文件，也不保存第二份业务状态。
- **独立工作台窗口** —— `workbench.html` 是公开的同源静态页，URL 中不含 token；数据只通过
  `/paper-translator/api/` 读取。窗口几何与阅读器开关放在宿主 viewer-state 缓存（UI 偏好存储，绝不是
  文档/任务的第二真源）。窗口显示哪篇论文由进程内活动视图决定；URL 的 `doc`/`job` 参数只用于没有该
  API 的旧宿主。
- **活动视图是进程内的** —— `activeView = {docId,jobId,at,updatedAt,rev}` 只存在于插件内存（不落盘、
  不进 localStorage）。控制台是唯一写入者，工作台只读跟随；插件重载或进程退出会重置为 `view:null`。
- **认证** —— cookie → 进程内 token → 同源 loopback 回退；跨站 403，匿名 401。
- **文本层是提取路径，视觉只在受限范围使用** —— 不使用 OCR、截屏或鼠标键盘自动化；无头 Chromium 只
  负责打印 PDF（以及渲染质检页面图）。视觉（当配置路由接受图片输入时）用于行间公式裁图重建与分批页面
  质检；所有视觉结果都与 KaTeX/确定性校验交叉核对，不可用时回退到已校验的提取器 LaTeX。只读
  `vision-probe` 路由只是诊断入口，从不改写任务产物。
- **不重排表格、不使用 Unicode 相似字符** —— 按索引插入原始裁图；公式是真正的 LaTeX/KaTeX。若视觉
  重建与确定性 LaTeX 都失败，行间公式可保留原始页面裁图作为可审计的最后手段 `image_fallback`
  （质量门禁 `warn`）；它从不取代正常公式路径，也从不绕过门禁。
- **数据本地性** —— 论文、随笔与任务产物留在工作区目录中。外部网络访问仅限用户主动发起的论文下载与
  插件的术语联网校验。
- **素材库 / 工作区安全** —— 登记的路径是工作区相对路径，并用 `ensureInside` 复核；来源路由只提供
  已记录的文档；默认删除保留工作区且从不删除工作区原件，`?workspace=1` 只删除宿主管理的文档目录。
- **文档工作区文件 API** —— 每个路径都是文档目录内的工作区相对 POSIX 路径，用 `ensureInside` **以及**
  realpath 检查（含中间路径分量）复核；symlink/junction、保留内部路径与任意文件系统路径都会被拒绝，
  递归删除从不跟随链接。读取/列出插件自管 `notes/`/`graph/`/`evidence/` 树保持开放，但对它们的写/删/
  建目录需要一次性文件审批（申请 → 用户批准/拒绝 → 带 `X-PT-Approval` 重放；待处理 TTL 5 分钟，
  批准→消费窗口 60 秒，每文档 ≤20 个，仅内存）；未批准的调用返回 409 `approval-required` 且无副作用。
  审批决定与执行的文件变更都会追加到文档审计日志。`docsRoot` 必须位于工作区内，且不得与插件管理的
  `jobs`/`uploads`/`library/files` 目录交叠。
- **真实随笔会话** —— 每个随笔节点对应一个独立 DSH 会话，只通过公开会话 API 创建/恢复（不 monkey-
  patch、不包裹宿主服务）；审批固定为 `never`（失败关闭），cwd 是工作区沙箱下的随笔根目录。宿主只订阅
  自己的会话，推送规范化 NDJSON（含 `todo-write`），从可见用户气泡中过滤宿主注入的上下文，并以会话
  日志作为对话记录的权威来源。标题是确定性的（`titleSource` 为
  `manual|seed|message|default|summary`）；手动标题永不覆盖，GraphPatch 重命名也会写回笔记 JSON 标题
  （`manual`）。关系图删除会给笔记 JSON 打墓碑；随笔会话只通过宿主原生 `workspaceController` 归档/
  取消归档（可逆、从不硬删除、保留会话日志），且这些操作都有审计。旧的任务作用域随笔仍为兜底阅读器
  保留。
- **原文访问受预算控制且限定作用域** —— 随笔回合获得 `[article-context]` 块（默认 `0` = 不限制，
  设置正数预算后按预算截断；由最新已完成翻译的 ReaderModelV2 生成），原文本身只能通过本节点自己的
  四个 agent 作用域 `article_*` 工具访问；没有已
  完成翻译的文档既不注入块，工具也返回 `{ok:false, reason:'article-not-ready'}`（从不抛错、从不编造
  文本）。HTTP 原文路由只读，只返回大纲/切片元数据与实际注入的切片，从不返回整块正文。
- **附件留在随笔根目录内** —— 上传文件写入该根节点的 `attachments/` 目录（名称清洗并限长，每根 ≤20
  个文件，每个 ≤ `maxUploadBytes`），通过随笔附件路由暴露，并以 `[attachments-context]` 块注入（默认
  `0` = 不限制，设置正数预算后按预算截断）；
  用户消息文本从不被改写。它们是普通工作区文件，由随笔 agent 自己的文件工具读取，不是第二个存储后端。
- **文件记忆留在随笔根目录与工作区内** —— 上传的记忆载荷写入 `<doc>/notes/<rootId>/file-memory/`，
  索引原子写为 `<rootId>/file-memory.json`（名称清洗并限长，每 root ≤100 条、每条 ≤ `maxUploadBytes`、
  文本预览 ≤5000 字符、二进制从不解析），通过 `file-memory` 路由暴露，并以 `[file-memory]` 块注入
  （预算复用现有随笔附件预算，`0` = 不限制）。子节点继承可见性而非副本；移除只从单个 note 解除，最后
  一个引用才删除载荷。文件是工作区数据，注入的预览/内容会作为随笔回合的一部分发送给配置的模型路由。
- **工作区是唯一源根** —— `resolveSourcePath` 只接受解析后位于配置工作区内（`workspaceDir`，否则宿主
  工作目录）的绝对或相对路径，要求是 `.pdf` 且不超过 `maxUploadBytes`，其余一律拒绝。任何平台都不再有
  会话工作目录回退；macOS 线同样执行这一规则。
- **文档关系图由宿主权威** —— 只有宿主写 `<doc>/graph/`；随笔 agent 通过 agent 作用域的
  `graph_patch`/`graph_query` 工具或 HTTP patch 路由提交符合 schema 的 GraphPatch，两者共享同一条
  校验/应用路径。agent 只能修改自己的子树（403 `graph/forbidden`）；HTTP patch 是文档级用户路径。
  边携带实际传给子节点的增量、父/子快照、写入前后 workScene、transition 与校验和，以及附加的单行
  关系 `label`。删除/移除/改父都是墓碑（从不物理删除）。每次用户/agent 变更都追加到只追加的
  `<doc>/graph/audit.jsonl`（2 MiB 轮转，保留最新 3 段）；由读取触发的补齐只创建缺失的节点/边。
  损坏/未知的 `graph.json` 会带警告从 `.bak` 恢复，或把它隔离为 `graph.corrupt-<ts>.json`——绝不
  静默丢弃。
- **证据树由宿主权威** —— 只有宿主写 `<doc>/evidence/`；随笔 agent 通过 agent 作用域的
  `evidence_add`/`evidence_query`/`evidence_link` 工具或 HTTP 路由提交内容寻址条目，两者共享同一条
  校验路径。条目按内容哈希幂等，二进制/图片载荷以 base64 读回，证据树按文档隔离。引用只检查引用是否
  存在（known/unknown），从不强迫模型引用。
- **技能是插件内部且由宿主权威** —— 运行时存储是唯一可编辑真源；随包 `skills/` 是只读首次运行种子。
  技能只通过插件自己的 `note-sessions` 上下文提供者注入插件自己的随笔会话（不包裹/代理宿主服务，不注册
  为全局能力），从不进入 Harness 全局技能目录，也从不进入翻译流水线。
- **阅读排版是客户端可读性修正** —— 阅读器/工作台/译文/打印输出共享同一套规范衬线字体栈（优先拉丁
  字体，其次已安装的 Regular `"Noto Serif SC"` CJK 字体及回退；不加载网络字体）。含 CJK 的文本块使用
  1.42×字号的显示行高下限；非 CJK 块保持提取到的行高。这不改变提取产物，也不改变 ReaderModelV2
  契约。
- **控制台 app shell 与开窗** —— 控制台是全高 app shell，页面本身从不滚动：顶栏 + 页内论文阅读器 +
  可折叠书签侧栏（240ms 开合、聚焦模式让位、280–880px 可调宽度、900px 以下变为浮层抽屉）。DSH 桌面端
  （Electron UA 或 `window.dshDesktop`）会把 http(s) `window.open` 交给系统浏览器并返回 null——桌面端
  只调用一次并把 null 视为成功；网页配置只尝试一次弹窗，仅弹窗被拦截时回退页内。
- **可读性与质量门禁** —— 仅当任务 `completed`、最终对齐已写入、`translated.html` 存在且不是渲染
  兜底、质量门禁不是 `blocked` 时任务才可读；运行中任务绝不暴露 ready 标记，也绝不自动打开半成品
  阅读器。`blocked` 时阅读器关闭并给出原因与重试入口，`warn` 保持可读，质检异常降级为 `warn`——
  绝不导致任务失败，也绝不伪造 `passed`。
- **跨窗口一致性只是失效通知** —— 两个窗口在变更后通过 `BroadcastChannel('paper-translator')` 广播
  `{kind,at}` 并重新读取宿主快照；通道从不承载业务真相。翻译选项是共享的 localStorage 键
  （`pt.translateOpts={targetLang,maxTerms}`），从 `health.defaults` 初始化。
- **重复翻译按文档拒绝** —— 同一 docId 或解析出的来源路径已有排队/运行中任务时，`POST /api/jobs`
  返回 409 与 `existingJobId`；该守卫同步登记，仅保证单进程内安全。
- **按任务删除** —— `DELETE /api/jobs/<id>` 只接受已结束任务（排队/运行中必须先取消，否则 409）；它
  删除记录与任务目录（不跟随符号链接），清除批次对该任务 id 的引用但保留 `sourcePath`，且从不触碰
  文档工作区中已聚合的产物或 `library.json`。

## 引用与上下文标记

插件使用一小组可见与不可见标记。它们是导航/上下文辅助，不是第二状态存储：每个标记都解析到宿主数据，
未知 id 按文本渲染。

| 标记 | 含义 |
|---|---|
| `[ev:<id>]` | 证据引用；回合结束后宿主把它解析成 NDJSON `citations {known,unknown}` 事件。工作台把它渲染为可点击 chip，打开对应证据条目。 |
| `[[block:<blockId>]]` | 把双语阅读器跳转到该块（`PTCompare.focusBlock`）；需要已翻译的文档。 |
| `[[file:<path>]]` | 打开文档工作区文件预览；工作区外路径回退为复制路径提示。 |
| `[[note:<noteId>]]` | 把工作台切换到该随笔。 |
| `[skill-context]`、`[graph-context]`、`[edge-context]`、`[article-context]`、`[attachments-context]`、`[file-memory]`、`[evidence-context]` | 注入随笔回合的上下文块（字节预算可配置，默认 `0` = 不限制）；它们以 NDJSON 帧报告（`[evidence-context]` 除外，它是注入前缀的一部分），并从可见用户气泡中剥离。`[file-memory]` 位于 `[attachments-context]` 之后。 |
| `引用:`、`句对:`、`页:`、`文本:` | `[edge-context]` 块内的行（种子/边载荷、句对、页码与文本）。 |
| `关系:`、`边传递:`、`已删除父节点:` | `[graph-context]` 父链内的行（关系标签、500 字符边增量、墓碑化祖先）。 |
| `[公式]` | 公式片段水合失败时替代裸 LaTeX 显示的阅读器徽章。 |
| `…[truncated N bytes]` / `…[truncated]` | 受预算控制的上下文块使用的按码点安全截断标记。 |

## 平台支持

插件在本地运行，因此依赖本机环境：Python（含 PyMuPDF）负责提取与渲染，Chromium 内核浏览器负责打印
最终 PDF。**环境** 标签页会检查两者并可安装缺失项。平台状态：**Windows** 已在维护者机器上完整验证；
**macOS** 的平台分支有单元测试，mock 测试会在 GitHub Actions 的 `macos-latest` 上运行，但真实
DSH + PyMuPDF + Chrome 运行**等待用户验证**；**Linux** 未验证且当前**不列为维护目标**——平台探测
代码保留，CI 的 `ubuntu-latest` mocked 分支仍会运行，但 CI 只证明分支逻辑，不代表真实运行；文档不
声明 Linux 支持。所有平台都只接受插件工作区内的源 PDF；macOS 线执行相同的“仅工作区”规则（早先的会话
工作目录源根已移除）。完整矩阵、探测顺序、常见安装位置、排查方式与如何提交 macOS 证据见
[PLATFORMS.md](PLATFORMS.md)。

## 已知限制

- PyMuPDF 不随 DSH 内置，配置的解释器必须提供它。最终 PDF 需要本地 Chrome/Chromium/Edge；没有浏览器
  时保留渲染器的兜底 PDF，且只能保证 HTML/Markdown。
- 行间公式携带尽力而为、经 KaTeX 校验的 LaTeX 字符串；文本层几何严重错乱或复杂多行推导可能不完美，
  但绝不会被替换成 Unicode。行内公式来自字体/几何转换，重度堆叠的行内分式可能被线性化。扫描版/纯图片
  或加密 PDF 需要 OCR，暂不支持（硬失败并带诊断信息）。
- 每块阅读样式是从文本层推导的附加尽力指标。部分 PDF 仍受已知提取缺陷影响：两栏 PDF 若栏间距极窄，
  可能被识别为单栏而导致两栏交错；参考文献区间按标题/续行规则划分，只有 `translateReferences=true`
  时才翻译；公式强制为居中样式，参考文献强制左对齐。
- 表格刻意以未经修改的原始裁图嵌入（只翻译图注）。
- 未翻译的论文只能以源 PDF 阅读（译文侧为空）；在任务创建前没有 LLM 预览。Word 文档可查看/预览，但
  不可翻译（翻译任务只接受 PDF）。
- 真实随笔会话需要 Harness `sessionController`/`approval` 服务；若周围组合不提供，随笔创建会报告
  `session.error`/503，而不会伪造会话。审批始终固定为 `never`（失败关闭），因此工作区外的工具动作会
  立即被拒绝。随笔会话在 Harness 会话列表中可见，但“在 Harness 中打开”只返回宿主 origin——深链受限。
- 每个随笔节点的对话记录从宿主会话日志派生，默认最多返回最后 300 行（硬上限 800 次请求；无分页），
  因此更早的历史不可达。标题是确定性的（种子/边前若干字符、第一条消息临时标题、每个成功回合后的一行
  摘要）；旧版占位标题在首次读取随笔列表/详情时惰性迁移。会话归档（归档/取消归档，从不硬删除）可通过
  HTTP API 使用，但不存在硬删除路径。笔记 JSON 变更以进程内按笔记的读取→修改→写入事务执行（跨进程
  写入者仍是理论缺口）。随笔及其会话保留在 `<doc>/notes/` 与 `~/.dsh/sessions/`；删除文档工作区不会
  清理其宿主会话日志。
- 文档关系图沿用随笔 agent 的权限边界：图工具是 agent 作用域，agent 只能修改自己的子树（403
  `graph/forbidden`；HTTP 用户 patch 仍是文档级）。按节点能力 token 尚未实现。GraphPatch
  `updateNode {title}` 会同时写关系图与笔记 JSON 标题；若笔记写入失败只记日志，不回滚已提交的图 patch。
  墓碑化节点拒绝写入。
- **关系图审计是写前置条件**：每个操作的审计意图在保存 `graph.json` 前追加。审计失败会以 503
  `graph/audit-unavailable` 中止补丁并保持 graph.json/笔记 JSON 不变；保存失败会追加尽力而为的
  `audit/rollback` 并重抛。缺少审计后端只对旧版/测试组合容忍。日志在 2 MiB 轮转并保留最新 3 段；
  `GET …/graph/audit` 只读当前段（轮转段无法通过 HTTP 读取）。墓碑**永久移除**（`purgeNode`）可把已墓碑
  的非根节点及其关联边永久删除（笔记文件同时删除、审计记录保留），但审计分段轮转与孤儿会话清理仍是
  后续批次，尚未实现；真实规模的复用/GC 行为只有 mock 测试覆盖。
- `GET …/graph` 与 `GET …/graph/export` 会运行幂等补齐，只创建缺失的节点/边；节点/边/查询读取不会
  触发。`graph/query?start=` 对已删除/未知起点默认返回 404，BFS 会过滤已删除/悬空项。关系图节点/边
  上限为 500/2000。`.bak` 恢复可能回退最近的墓碑，但审计日志仍保留记录。拖拽改父刻意未实现（改用父
  节点选择器）；真实拖拽/缩放/浮层手感与真实规模下的 500/2000 上限属于用户验收。
- **原文访问受预算控制且尽力而为**：原文索引由最新已完成翻译的 ReaderModelV2 派生（完成/删除会使索引失效），
  因此没有已完成任务的论文没有 `[article-context]`，所有原文工具都回答 `article-not-ready`。
  `article_read` 的 `page` 从该页第一个块开始向后继续（不是页面过滤器），仅引用的种子若超出块文本上限
  可能解析不到切片（`matchedBy:'none'`）。HTTP 路由从不返回整块正文。
- **随笔附件**：每根节点 ≤20 个文件、每文件 ≤ `maxUploadBytes`；每次请求上传一个文件（原始 body +
  `?name=`），名称会清洗且同名覆盖。列表/URL 复用只读文档文件内容路由，因此磁盘上已删除的文件会从列表
  消失。随笔没有附件时 `[attachments-context]` 块完全省略。
- **文件记忆**：每个随笔 root ≤100 条（服务端按 root 全部条目计数，工作台按当前 note 可见条目计数，因此
  root 已满时可能面板显示不足 100 仍被拒绝）、每文件 ≤ `maxUploadBytes`，且只有文本类文件有 5000 字符
  预览——PDF/图片/二进制预览为空且从不解析。本版本没有独立的文件记忆内容下载路由：工作台只打开文本预览
  或显示带路径的二进制提示，完整内容通过随笔 agent 的文件工具或 `file_memory_read` 读取。继承条目共享
  （非复制），删除只解除单个 note，最后一个引用才删除载荷；关系图把名称显示为 `kind:'file-memory'` 的
  workScene 产物（受既有产物上限裁剪），记忆变化不跨窗口广播。没有索引的旧随笔 root 按空处理。
- **自动命名与边标签是尽力而为**：成功回合后宿主最多发起两次有界模型调用（节点标题、空的父边标签），
  超时很短；失败时回退为确定性的一行标题/标签，绝不阻塞回合或 `done`。`titleSource:'manual'` 标题永不
  覆盖，未变化的标题报告 `unchanged`，空边标签在标签调用失败时可能保持为空。
- **图控制台与独立窗口是客户端，不是第二后端**：创建节点会先 POST 随笔路由再运行该节点首回合，因此和
  普通聊天回合一样需要可用模型路由；独立窗口遵循浏览器弹窗规则并通过 `BroadcastChannel` 同步变更。
- **引用 chip 是尽力导航**：`[ev:]`/`[[block:]]`/`[[file:]]`/`[[note:]]` 只在目标存在时生效（未知 id
  按文本或复制 id 提示渲染）；`[[block:]]` 需要已翻译文档且块聚焦成功。助手文本始终用 DOM 节点构建——
  模型输出绝不会被当作 HTML 赋值。
- 证据树沿用同样的随笔 agent 权限边界：证据工具是文档级，按节点能力 token 尚未实现。`MAX_ENTRIES=2000`
  / `MAX_REFS=200` 限制存在于代码中，但还没有自动化边界断言（不宣称已测试）。证据查询只搜索元数据与
  小文本正文（kind quote/note/derived/web 且 blob ≤128KB）；更大的文本与二进制载荷只提供元数据。本
  版本不会从论文自动 LLM 提取证据。
- Word/Office 预览需要可选的 Harness `officeToPdf` 服务；缺失时预览路由返回 `503`，文件仍可下载/外部
  打开。
- 文档工作区文件与文件面板只由宿主管理：没有内嵌编辑器，也没有文件重命名/移动界面；保留的内部文件名
  （`doc.json`、`source/link.json`、`output/job-*.json`、`output/preview/**`）对浏览器隐藏。插件自管
  `notes/`、`graph/`、`evidence/` 树可读/可列，但每次写/删/建目录都需要一次性用户审批；待处理审批只在
  进程内存中（插件重载即丢失）。
- 连续结构化阅读器是阅读视图，不是同步块编辑器：两栏各自滚动，只在需要时对齐（一次性双击，或自动对齐
  开启时悬停配对变化）；缩放/分屏/窗口变化后不会持续保持。结构按提取样式在块级别恢复——段落级
  粗体/斜体不逐字保留，表格保持原始裁图。近似的 1:N/N:M 组会被标记；低置信度对齐绝不会
  呈现为 1:1；未翻译块带徽章且不会画成配对。长文档按每栏 24 块分段懒挂载（无窗口回收）。打印会先渲染
  并水合所有内容，但**两栏在每张打印页上并非左右并排**：Chrome 会把超高的两栏网格按列拆分（原文页在前，
  译文页在后）——这是已知的后续事项。
- “不限制”（`0`）只移除插件侧上限，不代表模型侧没有上限：超大论文或随笔语料会一次性发送，仍可能触发
  模型的上下文/输出限制，因此模型页仍提供正数批处理/上下文上限。本版本未实现多智能体协作；所有阶段
  都使用配置的单一路由。
- 阅读器要求 `ReaderModelV2`（`version:2`）：v1 载荷在 `reader.html` 显示可读的“阅读数据版本过旧”
  状态，工作台在 404/409/v1/挂载失败时回退到 `reader.html` iframe。失败任务 → `reader.html` 的回退
  路径只有静态/HTTP mock 证据覆盖。
- 视觉公式重建与视觉质量门禁需要声明图片输入的模型路由及可用的 `python/pages_to_png.py`；任一不可用时
  公式阶段回退到旧版 *auto* 策略并标记 `vision_available=false`，质检降级为仅确定性检查（`warn`）。
  视觉质检问题是提示性的；真实的视觉质量仍需用户验收。以 `image_fallback` 收尾的行间公式是 `warn`，
  不是干净通过。
- 翻译完整性谓词刻意把逐字保留的提取残留排除在未翻译分母之外；普通段落与词形标题仍计入，被排除数量
  报告为 `verbatimExcluded`，门禁使用同一谓词，因此分母变化可解释但不会被静默隐藏。
- 质量门禁刻意让缺失 `translated.html` 与渲染器兜底的文档不可读（`blocked`）；这是产品决定，不是缺陷。
  `blocked` 的任务仍是已完成状态，其产物留在磁盘供检查，阅读器提供显式的“仍然阅读译文（质量警告）”
  路径。
- 特别高的竖版图可能占满整张 A4 页面；布局从不旋转它来适配。同一时间只运行一个任务（其余排队），以
  限制本机 CPU 与 API 使用。
- 术语联网校验是尽力而为：搜索提供方因部署而异，每个术语一次合并查询，没有可用来源的术语保留空
  `sources`。默认由模型决定术语数量（`maxTerms: 0`）。
- 旧版阅读器随笔聊天（任务作用域 `notes.json` + `/api/jobs/<id>/notes…`）是隔离的阅读子上下文，不是
  第二个主 agent。新的工作台随笔改用真实的文档级会话。
- 旧版随笔按任务存储在 `notes.json`；API 支持删除随笔，但阅读器目前只提供创建/编辑/子节点/回复，没有
  删除按钮。
- 工作台右键菜单是阅读器视图上的自定义 DOM 菜单（浏览器原生右键菜单无法被页面扩展）；在嵌入的
  PDF/Word iframe 内右键无法被页面拦截（浏览器安全边界）。宽度低于约 900px 时右侧栏按响应式规则隐藏
  （设计如此）。
- 运行时技能坞是插件内部功能，不是全局技能管理器：它只编辑插件自己的存储（只有磁盘安全上限，不是注入
  上限），不编辑技能 `references`（种子引用只读保留），注入本身没有字符预算也从不截断。损坏存储恢复与
  并发写入只有 mock 测试覆盖。
- 阅读排版是可读性修正，不是提取真相。在只安装了可变 Noto Serif SC 字体的机器上，Chromium 的 PDF 后端
  可能把 CJK 文本嵌入为 Type3 轮廓（可搜索、看起来是 Regular、文件更大）；PyMuPDF 兜底 PDF 嵌入
  Regular CJK 字体（绝不是 heavy/black 字重）。
- 控制台侧栏与开窗是 UI 行为，不是第二状态后端。桌面端插件无法观察系统浏览器是否真的打开了窗口——它
  只发起一次 `window.open`，并按设计把外壳的 null 返回视为成功。真实的 Electron 交接视觉、操作系统窗口
  管理、多显示器摆放与像素级视觉偏好仍属于用户验收。
- 跨窗口一致性使用失效通知而非推送 API：没有 SSE/WebSocket 通道。重复翻译守卫仅进程内有效（多个 Host
  实例共享同一工作区不受支持），批次入口状态由剩余任务重算；真实的批次恢复/守卫组合只有 mock 测试
  覆盖。
- 独立窗口是可选的：控制台配合页内阅读器即可完整使用。它依赖桌面端把 http(s) URL 交给系统浏览器，或
  网页配置下的同源弹窗；右侧栏 dock 备选方案保留但未实现。
- `workbench.html`（与 `reader.html` 一样）是公开静态页：它不含私有数据，但没有设置 frame-ancestors
  限制，恶意页面可能嵌入它并诱导点击其按钮；API 仍要求同源请求元数据。
- `workbench.css` / `workbench.js` / `workbench-notes.css` / `compare.css` / `compare.js` /
  `doc-reader.css` / `doc-reader.js` / `graph-view.css` / `graph-view.js` / `graph-console.js` /
  `graph-window.js` / `notes-refs.js` / `skill-picker.css` / `skill-picker.js` 使用 24h 缓存，HTML
  入口（`workbench.html`、`reader.html`、`graph-window.html`）为 `no-store`；修改这些资源时请更新
  HTML 的 `?v=` 查询参数。

## 开发、测试与 CI

仓库结构：`index.js` + `lib/`（宿主：任务、素材库、阅读模型、随笔、关系图、证据、原文访问、文件记忆、
技能、命名、模型设置）、`client.js`（控制台）、`assets/`（工作台、阅读器、图控制台/窗口、共享渲染器）、
`python/`（PyMuPDF 提取 + 渲染器）、`tools/`（mocked 离线测试与 CI 辅助）、`.github/workflows/`
（CI、Windows 自动发布与暂停的 npm 发布）、`docs/`（环境、平台与本文档）。

```bash
npm test                # = node tools/run-tests.mjs（mocked 离线套件）
npm run hygiene         # 仓库卫生门禁（禁止真实论文、本机路径或密钥）
npm run workflows       # GitHub Actions YAML lint
npm run pack:check      # npm pack --dry-run 审计发布 tarball
npm run ci              # 以上全部
```

- `node tools/run-tests.mjs` 串行运行显式测试清单并返回一个聚合退出码；传子串
  （`node tools/run-tests.mjs graph`）可跑子集，也可直接运行单个文件。`PT_REQUIRE_ALL_TESTS=1` 是
  CI 严格模式：清单中的测试若在检出中缺失会让运行失败，而不是被跳过。
- 只有 `tools/test_pipeline.mjs` 被刻意排除：它需要真实的本机 Python + PyMuPDF/Chromium 工具链与外部
  论文，因此由真实的流水线冒烟测试覆盖。其他所有测试都是自包含的：`tools/test_host.mjs` 优先使用
  工作区论文（`PT_TEST_PDF`），否则回退到内置合成样本 `tools/fixtures/sample-paper.pdf`，因此可在
  检出内离线运行，也可在 CI 中运行。
- 套件是 mocked/离线的：只用 Node 内置模块、临时目录、内置样本与假服务——不需要 DSH Host、浏览器或
  模型调用。平台相关行为由 `tools/test_platform.mjs` 覆盖（venv 路径、解释器/浏览器候选、
  `resolvePython`/`resolveChrome` 顺序、无头 Chrome argv、工作区路径规则），模型配置由
  `tools/test_model_settings.mjs` 覆盖，模型面板由 `tools/test_models_ui.mjs` 覆盖，阅读器自动对齐/
  高亮契约由 `tools/test_reader_align.mjs` 覆盖（静态源码检查 + DOM shim 行为测试）。持久文件记忆在存储
  层由 `tools/test_file_memory.mjs` 覆盖（同名覆盖、100 条上限、预览、继承、引用计数解除、路径逃逸、
  原子与并发写入、旧数据空读），真实随笔路由/工具/图产物由 `tools/test_host.mjs` 覆盖，随笔面板 UI 由
  `tools/test_workbench_memory.mjs` 覆盖（静态 + DOM shim 行为）。
- CI（`.github/workflows/ci.yml`）在每次 push/PR 运行两个 job：`verify` 在 ubuntu-latest 上跑
  Node 20 / 22 / 24 矩阵（workflow-YAML lint、对所有已跟踪 `.js`/`.mjs` 执行 `node --check`、
  `python -m py_compile`、严格模式 mocked 套件、仓库卫生门禁与 npm tarball 审计）；`cross-platform`
  在 `ubuntu-latest` / `macos-latest` / `windows-latest` 上跑 Node 22 + Python 3.12（同样的静态
  检查、`tools/test_platform.mjs`、严格 mocked 套件与卫生门禁）。`cross-platform` job 只证明平台分支
  与 mocked 套件——它不启动 DSH，也不运行 PyMuPDF 或 Chrome。
- 发布（`.github/workflows/publish.yml`）在 `v*` tag 上运行，但排除 `v*-macos`（macOS 线有自己
  的发布工作流；手动 dispatch 也会跑检查，只有 `publish` 输入字面为 `publish` 时才发布）：它校验
  tag 等于 `v` + `package.json` 版本，运行同样的测试/卫生/pack 检查，然后用
  `npm publish --provenance --access public` 发布。缺少 `NPM_TOKEN` 密钥时会打印跳过提示并仍然成功；
  添加密钥后重跑即可发布。
- **Windows 发布已自动化。** `.github/workflows/release-windows.yml` 监听 `v*` tag（排除
  `v*-macos`）以及带已存在 tag 的手动 `workflow_dispatch`：两个 job 都 checkout 该 tag，校验 tag 等于
  `v` + `package.json` 版本，在 Windows 上跑 workflow lint、`node --check`/`py_compile`、严格 mocked
  套件与卫生门禁，然后在 Ubuntu 上构建 `dsh-paper-translator-<版本>-windows.tgz` + `.sha256` 并创建或
  更新 `(Windows)` release（`gh release create --verify-tag`；已有 release 只用 `--clobber` 替换资产
  并纠正规范标题，历史 notes 保留）。资产始终由 tag 指向的提交构建，绝不用分支 HEAD。见
  [RELEASES.md](RELEASES.md)。
- **当前分发渠道是 GitHub Releases，不是 npm。** npm 发布暂不可用，因此每个 release 页面附带按平台命名的
  可下载 tarball（例如 *dsh-paper-translator 1.14.3 (Windows)* 下的
  `dsh-paper-translator-1.14.3-windows.tgz`）。release 标题和资产名都会注明平台；macOS 线在适配同一
  版本后以独立 `(macOS)` release 发布 `dsh-paper-translator-<版本>-macos.tgz`，本版本不提供 Linux
  构建。tarball 作为本地 DSH 包安装（`dsh plugin --profile <name> add <path-to-tgz>`，或插件页面的
  本地路径安装），然后重载 DSH。
- `assets/reader-sample.json` 是**完全合成的演示样本**（两页虚构论文），供 `reader.html?mock=1`
  使用；不含任何真实出版物材料。仓库不包含用户论文、任务或随笔。
- `tools/ci/check-repo-hygiene.mjs` 扫描已跟踪文件中的真实论文/任务痕迹、绝对本机路径与凭据；
  `tools/ci/check-pack-contents.mjs` 断言 npm tarball 只包含预期文件。两者都在 CI 中运行，泄漏会导致
  构建失败。
- 真实 Host 的 API/UI 验证与无头浏览器检查是一次性批次产物，保存在发布包之外；用户/操作系统层面的视觉
  验收仍需人工完成。
