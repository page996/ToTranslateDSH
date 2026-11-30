# Development, review and test workflow / 开发、评审与测试流程

[Back to English README](../README.md) · [中文入口页](../README.zh-CN.md) · [Releases](RELEASES.md) · [macOS setup](MACOS.md) · [Platforms](PLATFORMS.md) · [Environment](ENVIRONMENT.md)

This page describes how work on this plugin is organised: the two development environments, the
branch model, where a change belongs, the test matrix, the review and verification path, commit
messages, and the data/docs rules. The current release is **1.14.0**; the release side is in
[RELEASES.md](RELEASES.md).

## Repository layout

| Path | What it is |
|---|---|
| `index.js` | DSH host plugin: HTTP routes, agent tools, job/note orchestration (the largest file; changes here are integrated by the maintainer) |
| `client.js` | DSH client plugin (the console UI: sidebar tabs, models/environment panels) |
| `lib/` | Pure-ish modules used by the host: extraction/translation pipeline, notes, note file memory, graph, evidence, workspace, environment detection |
| `python/` | `env_probe.py`, `extract_paper.py`, `render_paper.py` (PyMuPDF extraction and PDF rendering) |
| `assets/` | Browser code: reader, workbench, doc reader, graph view, vendored KaTeX |
| `tools/` | Node test suites and CI helpers; tests are plain `node tools/test_*.mjs` files |
| `.github/workflows/` | CI (`ci.yml`), the automated Windows release (`release-windows.yml`) and the paused npm publish (`publish.yml`) |
| `docs/` | Packaged documentation (this file, DETAIL, PLATFORMS, ENVIRONMENT, RELEASES, MACOS) |
| `skills/`, `locale/` | Agent skills and EN/ZH UI strings |

## Development environments

**Windows** (the platform the end-to-end pipeline is verified on)

- Git for Windows (Git Bash is what the CI scripts use), Node.js 20/22/24 (24 is fine locally; CI
  runs all three), and Python 3.10+ with PyMuPDF only if you want to run the real pipeline locally.
  The mocked test suite needs Node only.
- Chrome/Edge/Chromium for PDF output; the plugin detects it at runtime (see
  [PLATFORMS.md](PLATFORMS.md)).

**macOS** (the macOS release line)

- Xcode Command Line Tools, Node.js 20/22/24, and — for the real pipeline — Python 3.9+ with PyMuPDF
  and Chrome/Chromium. The complete setup (worktree, DSH local install, environment self-check,
  headless Chrome, common failures) is in [MACOS.md](MACOS.md).

Both environments run the same offline mocked suite; no test downloads a paper or calls a network
service. Do not add npm dependencies: the repository has none and CI expects none.

## Branch model

| Branch | Purpose |
|---|---|
| `main` | Windows release line; the only branch Windows assets are released from |
| `macos-<version>` | macOS release line for the same version; carries the macOS runtime deltas and its own CI/release workflows |
| short-lived topic branches | `fix/<area>`, `feat/<area>`, `docs/<area>` — one purpose per branch, merged into the line they belong to |

- Create topic branches from the line you are changing and open a pull request into that line. Do not
  mix Windows and macOS feature work in one branch.
- The macOS branch merges `origin/main` regularly and immediately before a new version (see
  [RELEASES.md](RELEASES.md)); conflicts are resolved by keeping the Windows behaviour and re-applying
  only the macOS deltas.
- Never push to a release tag or edit a GitHub release by hand: both are produced by the release
  workflow. Rebuilding an existing release is a documented workflow dispatch
  ([RELEASES.md](RELEASES.md) → *Rebuilding an existing release from its tag*).

## Where a change belongs

| Change | Line |
|---|---|
| Translation/extraction/reader/workbench/notes/graph/evidence features, Windows behaviour, docs | `main` |
| Interpreter/browser discovery on macOS, `.app` interpreter handling, macOS fonts, macOS CI/release workflows | `macos-<version>` |
| Shared feature that the macOS line must also get | `main` first, then merge into `macos-<version>` |

The macOS deltas are deliberately small: `lib/env.js`, `lib/pipeline.js`, `index.js` (startup
environment check), `python/render_paper.py` (fallback-PDF fonts) and the macOS
tests/workflows/docs. Anything else that differs between the lines is a bug: first check whether the
change belongs on `main`.

## Test matrix

| Command | Needs | What it proves |
|---|---|---|
| `npm test` / `node tools/run-tests.mjs` | Node only | The offline mocked suite: extract/translate/reader/notes/file-memory/graph/evidence/models/platform/host and the UI logic |
| `node tools/test_platform.mjs` | Node only | Cross-platform candidate logic: interpreter/browser paths, venv layout, headless-Chrome argv, workspace rules |
| `npm run workflows` | Node only | Workflow YAML lint plus the release-line policy checks (`v*` vs `v*-macos`, tag checkout, `--verify-tag`) |
| `npm run hygiene` | Node + Git | The repository hygiene gate: no machine paths, private data, credentials, caches or oversized tracked files |
| `npm run pack:check` | Node + npm | The tarball audit: the published file list, no CI internals/private state, size budget |
| `npm run ci` | Node + npm | `workflows` → `hygiene` → `test` → `pack:check`; CI additionally runs the `node --check` and `python -m py_compile` syntax gates before the same steps |
| `node tools/test_pipeline.mjs` | Real Python + PyMuPDF + Chrome + a paper | The real extraction → translation → render → PDF pipeline (not in the mocked suite; run on a machine with the toolchain) |
| `node tools/ci/check-macos-toolchain.mjs` | macOS + PyMuPDF + Chrome | The real macOS toolchain gate on the macOS line (`npm run ci:macos`), also run by `ci-macos.yml` and by the macOS release workflow |

CI runs `ci.yml` on every push to `main` and every pull request: one `verify` job on Node 20/22/24
(workflow lint, `node --check` over every tracked module, `python -m py_compile`, the strict mocked
suite, hygiene, tarball audit) and one `cross-platform` job on `ubuntu-latest`/`macos-latest`/
`windows-latest`. The mocked jobs prove platform branches, not a real DSH/PyMuPDF/Chrome run; the real
pipeline and the macOS toolchain gate are the evidence that promotes a platform (see
[PLATFORMS.md](PLATFORMS.md)). Releases are not created by hand: `release-windows.yml` builds the
Windows asset from a `v*` tag and the macOS line's `release-macos.yml` builds the `v*-macos` asset;
[RELEASES.md](RELEASES.md) is the canonical process.

## Review and verification path

1. **Contract first.** Write down the goal, acceptance criteria, non-goals, allowed write scope and
   the rollback plan before changing code. This is what the review and the verification are checked
   against.
2. **One writer per file area.** Parallel work is split by files, not by sentence: only one change at
   a time owns `index.js`, `client.js`, a given asset file or the documentation library. Work that
   touches another area's files goes through that area's owner.
3. **Deterministic gates before review.** Run `npm run ci` (plus the real pipeline or macOS gate when
   the change touches them) and keep the output as evidence. A change is not "reviewed" until the
   deterministic gates pass on the final commit.
4. **Independent review.** Someone other than the author reviews the diff against the contract:
   correctness, error paths, data compatibility, test coverage, scope creep, and whether the docs
   still describe the behaviour. Review findings are fixed or explicitly dispositioned, not silently
   dropped.
5. **Human sign-off for releases.** Code-level sign-off happens on a specific commit; any later
   commit invalidates it. Only a human decides to release, and only after the release workflow's own
   gates pass. Never self-approve a release, never tag a commit whose CI is not green.
6. **Batch bookkeeping is not shipped.** Review reports, verification reports, scratch fixtures and
   decision notes live in a local working directory (never `tmp/` inside the repository) and are not
   committed. The repository only keeps the code, the packaged docs and the CI gates.

## Commit messages

- Use one line: `<Area>: <imperative summary>`, for example `Reader: keep the highlight inside the
  text line` or `Docs: document the two release lines`. Keep one purpose per commit; formatting-only
  churn should not be mixed with behaviour changes.
- Releases use the version as the subject: `dsh-paper-translator <version>`; the tag and the release
  body are generated from the workflow, not typed by hand.
- Reference the user-visible effect and the verified command in the body when the change is
  non-obvious. Do not put machine paths, private data or credentials in messages.

## Data compatibility rules

- Only **add** optional fields, state files or directories. Existing jobs, library papers, notes,
  graphs and evidence trees must keep loading unchanged; a missing new file means "empty", not an
  error. This is how the per-note file memory was added: `file-memory.json` is optional and a note
  root without it reads as an empty memory.
- Never rewrite, delete or migrate user papers/notes as part of a feature. A migration may only copy
  forward, and only with a versioned state file (for example a `version` field inside the file).
- New state stays inside the plugin workspace (`<workspace>/.dsh-paper-translator`). Do not add
  absolute machine paths to configuration; keep the empty-string-means-detect contract.
- Tests use temporary directories and synthetic fixtures only. Never point a test at a real paper,
  note or user configuration.

## Documentation ownership

- `README.md`, `README.zh-CN.md`, `docs/**`, `locale/**` and the formal product description have a
  single documentation owner per change. Implementers do not edit the documentation library
  directly: they report the needed changes (routing, UI labels, defaults, limitations) to the owner.
- Documentation must match the code and the workflows as actually implemented; if a description and
  the behaviour disagree, the behaviour is the truth and the doc is fixed in the same change window.
- Keep both languages in sync, keep every internal link and anchor valid, and never include machine
  paths, private paper/note content, real job or document identifiers, batch identifiers or
  credentials.

## 开发、评审与测试流程（中文摘要）

- **环境**：Windows 用 Node 20/22/24 + Git Bash（跑真实链路时再装 Python 3.10+ / PyMuPDF / Chrome）；
  macOS 的环境配置（CLT、Python/PyMuPDF、Chrome、worktree、本地安装、自检与常见问题）见
  [MACOS.md](MACOS.md)。测试全部离线、无 npm 依赖。
- **分支**：`main` 是 Windows 线；`macos-<版本>` 是 macOS 线；临时分支按 `fix/`、`feat/`、`docs/`
  命名，一个分支只做一件事，向所属线提 PR。macOS 分支定期并发布前合 `origin/main`，冲突处理原则是
  “保留 Windows 行为，只重贴 macOS 差异”。
- **改动落点**：Windows/通用功能与文档落 `main`；解释器/浏览器探测、`.app` 解释器、macOS 字体、
  macOS CI/发布工作流只落 `macos-<版本>`；共享功能先在 `main` 落地再合入 macOS 线。
- **测试矩阵**：`npm test`（离线 mocked）、`node tools/test_platform.mjs`（跨平台候选逻辑）、
  `npm run workflows`（工作流 lint + 发布线策略断言）、`npm run hygiene`、`npm run pack:check`、
  `npm run ci`（以上串联）；真实链路 `node tools/test_pipeline.mjs`（需真实 Python/PyMuPDF/Chrome），
  macOS 线另有 `node tools/ci/check-macos-toolchain.mjs`（`npm run ci:macos`）。CI 的 mocked job 只证明
  平台分支，真实运行证据见 [PLATFORMS.md](PLATFORMS.md)。
- **评审/验证**：先写清目标、验收、非目标、写入范围与回滚；同一文件区域同一时间只有一个写入者；
  先跑确定性门禁再评审；由作者之外的人按契约独立复核 diff；release 由人工签字，且只对具体 commit
  签字；评审/验证记录留在本地工作目录，不提交。
- **提交信息**：`<区域>: <祈使句摘要>`，一次提交一个目的；发布提交主题为
  `dsh-paper-translator <版本>`；tag/release 由工作流生成，不手工创建或修改。
- **数据兼容**：只新增可选字段/文件/目录，旧数据必须可读；缺失新文件视为空；不迁移、不删除用户论文与
  随笔；新状态只写在插件工作区内；测试只用临时目录与合成样本。
- **文档 owner**：README/README.zh-CN/docs/locale 与正式产品描述只有一个文档 owner；实现者把需要
  更新的内容报告给 owner。文档必须与代码和 workflow 实际行为一致，中英文同步、链接锚点有效，且不得
  出现本机路径、真实论文/随笔内容、真实 job/文档 ID、批次号或凭据。
