# Documentation / 文档

This folder is the packaged documentation for the Paper PDF Translator plugin. The repository
root holds the landing pages; this index points at the document that answers each question.

## English

| Document | What it covers |
|---|---|
| [`../README.md`](../README.md) | Landing page: formal description, install, 60-second quick start, feature highlights, models entry, platform matrix, documentation links. |
| [`../README.zh-CN.md`](../README.zh-CN.md) | The same landing page in Simplified Chinese. |
| [`DETAIL.md`](DETAIL.md) | Full reference: capability detail (including the persistent note file memory), architecture, HTTP API surface, configuration, data directory layout, contracts and boundaries, reference markers, platforms, known limitations, development/tests/CI. |
| [`DETAIL.zh.md`](DETAIL.zh.md) | 完整中文参考（与 `DETAIL.md` 结构一致）。 |
| [`PLATFORMS.md`](PLATFORMS.md) | Platform support matrix and evidence layers (Windows verified, macOS pending user verification, Linux unverified and not maintained), runtime requirements, interpreter/browser discovery order, common install locations, how to submit macOS evidence, troubleshooting. |
| [`RELEASES.md`](RELEASES.md) | The two release lines (Windows/macOS), their tags, assets and CI workflows, the tag/version invariants, the automated Windows release, the macOS follow-up routine, rollback and branch protection. |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | Development environments, branch model, where a change belongs, the test matrix, the review/verification path, commit messages and the data/docs ownership rules. |
| [`MACOS.md`](MACOS.md) | macOS configuration manual: prerequisites, git worktree, local install/link, environment self-check (`DSH_PRIMARY_RUNTIME`, Python/PyMuPDF/Chrome), test commands, manual end-to-end check, macOS-specific problems and syncing with `main`. |
| [`ENVIRONMENT.md`](ENVIRONMENT.md) | Environment self-check: dependency list, install target, virtual-environment layout, mirrors, overrides, fonts and security notes. |

Quick pointers:

- Install from the release for your platform (`dsh-paper-translator-<version>-windows.tgz` /
  `dsh-paper-translator-<version>-macos.tgz` on its own release), first run and the package name →
  [`../README.md`](../README.md) → *Install*.
- Product capabilities (extraction, translation, reader, notes, graph, evidence, skills) →
  [`DETAIL.md`](DETAIL.md) → *Contents*.
- Persistent per-note file memory (workbench upload, `[file-memory]` context, `file_memory_*` tools,
  graph artifacts, child inheritance, limits and API) → [`DETAIL.md`](DETAIL.md) → *Persistent file
  memory*.
- Host state on disk (jobs, library, document workspaces, notes, graph, evidence) →
  [`DETAIL.md`](DETAIL.md) → *Data directory layout*.
- Host/console architecture → [`DETAIL.md`](DETAIL.md) → *Architecture*.
- HTTP API surface and the `health` contract → [`DETAIL.md`](DETAIL.md) → *HTTP API surface*.
- Bundle configuration (`targetLang`, `equationRepair`, `qaMode`, …) →
  [`DETAIL.md`](DETAIL.md) → *Configuration*.
- Model settings and provider API keys → [`DETAIL.md`](DETAIL.md) → *Model settings and API keys*.
- Platform support and evidence layers → [`PLATFORMS.md`](PLATFORMS.md).
- Release lines, tags/assets, automated Windows release and the macOS routine → [`RELEASES.md`](RELEASES.md).
- Development, testing and review flow → [`DEVELOPMENT.md`](DEVELOPMENT.md).
- Configuring a Mac for the macOS line → [`MACOS.md`](MACOS.md).
- Environment self-check, Python/browser discovery, install target, mirrors →
  [`ENVIRONMENT.md`](ENVIRONMENT.md).
- Known limitations → [`DETAIL.md`](DETAIL.md) → *Known limitations*.

## 中文

本目录是插件随包发布的文档索引。仓库根目录是入口页，本索引说明每个问题应该查哪份文档。

| 文档 | 内容 |
|---|---|
| [`../README.zh-CN.md`](../README.zh-CN.md) | 中文入口页：正式简介、安装、60 秒快速开始、功能要点、模型入口、平台矩阵与文档导航。 |
| [`../README.md`](../README.md) | 同一入口页的英文版。 |
| [`DETAIL.zh.md`](DETAIL.zh.md) | 完整中文参考：功能细节（含持久文件记忆）、架构、HTTP API、配置、数据目录、契约边界、引用标记、平台、已知限制、开发与 CI。 |
| [`DETAIL.md`](DETAIL.md) | 同一参考的英文版。 |
| [`PLATFORMS.md`](PLATFORMS.md) | 平台支持矩阵与证据层级（Windows 已验证、macOS 等待用户验证、Linux 未验证且暂不维护）、运行需求、解释器/浏览器探测顺序、常见安装位置、如何提供 macOS 证据、排查。 |
| [`RELEASES.md`](RELEASES.md) | 两条版本线（Windows/macOS）：tag、资产、CI 工作流，tag/版本不变式，Windows 自动发布、macOS 跟进流程、回滚与分支保护。 |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | 开发环境、分支模型、改动落点、测试矩阵、评审/验证路径、提交信息与数据/文档归属规则。 |
| [`MACOS.md`](MACOS.md) | macOS 配置手册：前提、git worktree、本地安装/链接、环境自检（`DSH_PRIMARY_RUNTIME`、Python/PyMuPDF/Chrome）、测试命令、手动端到端检查、macOS 特有问题与同步 `main`。 |
| [`ENVIRONMENT.md`](ENVIRONMENT.md) | 环境自检：依赖清单、安装目标、虚拟环境结构、镜像源、覆盖项、字体与安全说明。 |

快速定位：

- 安装、首次运行与包名 → [`../README.zh-CN.md`](../README.zh-CN.md) → *安装*。
- 功能细节（提取、翻译、阅读器、随笔、关系图、证据、技能）→
  [`DETAIL.zh.md`](DETAIL.zh.md) → *目录*。
- 随笔持久文件记忆（工作台上传、`[file-memory]` 上下文、`file_memory_*` 工具、图产物、子节点继承、
  上限与 API）→ [`DETAIL.zh.md`](DETAIL.zh.md) → *文件记忆*。
- 宿主磁盘状态（任务、素材库、文档工作区、随笔、关系图、证据）→
  [`DETAIL.zh.md`](DETAIL.zh.md) → *数据目录结构*。
- 宿主/控制台架构 → [`DETAIL.zh.md`](DETAIL.zh.md) → *架构*。
- HTTP API 与 `health` 契约 → [`DETAIL.zh.md`](DETAIL.zh.md) → *HTTP API 一览*。
- bundle 配置（`targetLang`、`equationRepair`、`qaMode` 等）→
  [`DETAIL.zh.md`](DETAIL.zh.md) → *配置*。
- 模型设置与服务商 API Key → [`DETAIL.zh.md`](DETAIL.zh.md) → *模型设置与 API Key*。
- 平台支持与证据层级 → [`PLATFORMS.md`](PLATFORMS.md)。
- 版本线、tag/资产、Windows 自动发布与 macOS 发布流程 → [`RELEASES.md`](RELEASES.md)。
- 开发、测试与评审流程 → [`DEVELOPMENT.md`](DEVELOPMENT.md)。
- macOS 端的插件配置 → [`MACOS.md`](MACOS.md)。
- 环境自检、Python/浏览器探测、安装目标与镜像源 → [`ENVIRONMENT.md`](ENVIRONMENT.md)。
- 已知限制 → [`DETAIL.zh.md`](DETAIL.zh.md) → *已知限制*。

批次工作目录、验收记录与决策草稿属于本地开发工作区，不随 npm 包发布，也不在本目录中。
