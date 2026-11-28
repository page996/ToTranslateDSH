# Documentation / 文档

This folder is the packaged documentation index for the Paper PDF Translator plugin. The complete
reference is the repository [`README.md`](../README.md); the table below points at the section that
answers each question.

## English

| Topic | Where |
|---|---|
| Install, first run and the npm scope of the package | [`README.md`](../README.md) → *Install / 安装* |
| Product capabilities (extraction, translation, reader, notes, graph, skills, evidence) | [`README.md`](../README.md) → *What it does* |
| Host state on disk (jobs, library, document workspaces, notes, graph, evidence) | [`README.md`](../README.md) → *Where things live* |
| Host/console architecture | [`README.md`](../README.md) → *Architecture* |
| HTTP API surface and the `health` contract | [`README.md`](../README.md) → *HTTP API surface* |
| Bundle configuration (`targetLang`, `equationRepair`, `qaMode`, …) | [`README.md`](../README.md) → *Configuration* |
| Job artifacts, quality gate and observability | [`README.md`](../README.md) → *Job outputs and observability* |
| Authority/safety boundaries | [`README.md`](../README.md) → *Contracts and boundaries* |
| Tests, repository hygiene and GitHub Actions CI/CD | [`README.md`](../README.md) → *Development, tests and CI* |
| Environment self-check, Python/browser discovery, install target, mirrors | [`ENVIRONMENT.md`](ENVIRONMENT.md) |
| Known limitations | [`README.md`](../README.md) → *Known limitations* |

## 中文

本目录是插件随包发布的文档索引。完整功能、HTTP API、配置项、开发与 CI 说明见仓库根目录的
[`README.md`](../README.md)；环境自检（Python、浏览器、虚拟环境与 pip 镜像源）见
[`ENVIRONMENT.md`](ENVIRONMENT.md)。

协作流程、验收记录与决策文档属于开发工作区，不随 npm 包发布，也不在本目录中。
