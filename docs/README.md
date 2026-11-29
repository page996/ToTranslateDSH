# Documentation / 文档

This folder is the packaged documentation for the Paper PDF Translator plugin. The repository
root holds the landing pages; this index points at the document that answers each question.

## English

| Document | What it covers |
|---|---|
| [`../README.md`](../README.md) | Landing page: formal description, install, 60-second quick start, feature highlights, models entry, platform matrix, documentation links. |
| [`../README.zh-CN.md`](../README.zh-CN.md) | The same landing page in Simplified Chinese. |
| [`DETAIL.md`](DETAIL.md) | Full reference: capability detail, architecture, HTTP API surface, configuration, data directory layout, contracts and boundaries, reference markers, platforms, known limitations, development/tests/CI. |
| [`DETAIL.zh.md`](DETAIL.zh.md) | 完整中文参考（与 `DETAIL.md` 结构一致）。 |
| [`PLATFORMS.md`](PLATFORMS.md) | Platform support matrix and evidence layers (Windows verified, macOS verified in 1.12.0, Linux unverified and not maintained), runtime requirements, interpreter/browser discovery order (including the runtime shipped with DSH Desktop), common install locations, the macOS verification run, troubleshooting. |
| [`RELEASES.md`](RELEASES.md) | The two release lines (Windows/macOS), their tags, assets, CI workflows, how each line is tested and maintained independently. |
| [`ENVIRONMENT.md`](ENVIRONMENT.md) | Environment self-check: dependency list, install target, virtual-environment layout, mirrors, overrides, fonts and security notes. |

Quick pointers:

- Install from the release for your platform (`dsh-paper-translator-<version>-windows.tgz` /
  `dsh-paper-translator-<version>-macos.tgz`), first run and the package name → [`../README.md`](../README.md) → *Install*.
- Product capabilities (extraction, translation, reader, notes, graph, evidence, skills) →
  [`DETAIL.md`](DETAIL.md) → *Contents*.
- Host state on disk (jobs, library, document workspaces, notes, graph, evidence) →
  [`DETAIL.md`](DETAIL.md) → *Data directory layout*.
- Host/console architecture → [`DETAIL.md`](DETAIL.md) → *Architecture*.
- HTTP API surface and the `health` contract → [`DETAIL.md`](DETAIL.md) → *HTTP API surface*.
- Bundle configuration (`targetLang`, `equationRepair`, `qaMode`, …) →
  [`DETAIL.md`](DETAIL.md) → *Configuration*.
- Model settings and provider API keys → [`DETAIL.md`](DETAIL.md) → *Model settings and API keys*.
- Platform support and evidence layers → [`PLATFORMS.md`](PLATFORMS.md).
- Environment self-check, Python/browser discovery, install target, mirrors →
  [`ENVIRONMENT.md`](ENVIRONMENT.md).
- Known limitations → [`DETAIL.md`](DETAIL.md) → *Known limitations*.

## 中文

本目录是插件随包发布的文档索引。仓库根目录是入口页，本索引说明每个问题应该查哪份文档。

| 文档 | 内容 |
|---|---|
| [`../README.zh-CN.md`](../README.zh-CN.md) | 中文入口页：正式简介、安装、60 秒快速开始、功能要点、模型入口、平台矩阵与文档导航。 |
| [`../README.md`](../README.md) | 同一入口页的英文版。 |
| [`DETAIL.zh.md`](DETAIL.zh.md) | 完整中文参考：功能细节、架构、HTTP API、配置、数据目录、契约边界、引用标记、平台、已知限制、开发与 CI。 |
| [`DETAIL.md`](DETAIL.md) | 同一参考的英文版。 |
| [`PLATFORMS.md`](PLATFORMS.md) | 平台支持矩阵与证据层级（Windows 已验证、macOS 等待用户验证、Linux 未验证且暂不维护）、运行需求、解释器/浏览器探测顺序、常见安装位置、如何提供 macOS 证据、排查。 |
| [`RELEASES.md`](RELEASES.md) | 两条版本线（Windows/macOS）：tag、资产、CI 工作流，以及各自的独立测试与维护流程。 |
| [`ENVIRONMENT.md`](ENVIRONMENT.md) | 环境自检：依赖清单、安装目标、虚拟环境结构、镜像源、覆盖项、字体与安全说明。 |

快速定位：

- 安装、首次运行与包名 → [`../README.zh-CN.md`](../README.zh-CN.md) → *安装*。
- 功能细节（提取、翻译、阅读器、随笔、关系图、证据、技能）→
  [`DETAIL.zh.md`](DETAIL.zh.md) → *目录*。
- 宿主磁盘状态（任务、素材库、文档工作区、随笔、关系图、证据）→
  [`DETAIL.zh.md`](DETAIL.zh.md) → *数据目录结构*。
- 宿主/控制台架构 → [`DETAIL.zh.md`](DETAIL.zh.md) → *架构*。
- HTTP API 与 `health` 契约 → [`DETAIL.zh.md`](DETAIL.zh.md) → *HTTP API 一览*。
- bundle 配置（`targetLang`、`equationRepair`、`qaMode` 等）→
  [`DETAIL.zh.md`](DETAIL.zh.md) → *配置*。
- 模型设置与服务商 API Key → [`DETAIL.zh.md`](DETAIL.zh.md) → *模型设置与 API Key*。
- 平台支持与证据层级 → [`PLATFORMS.md`](PLATFORMS.md)。
- 环境自检、Python/浏览器探测、安装目标与镜像源 → [`ENVIRONMENT.md`](ENVIRONMENT.md)。
- 已知限制 → [`DETAIL.zh.md`](DETAIL.zh.md) → *已知限制*。

协作流程、验收记录与决策文档属于开发工作区，不随 npm 包发布，也不在本目录中。
