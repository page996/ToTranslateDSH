# Release lines and release process / 版本线与发布流程

[Back to English README](../README.md) · [中文入口页](../README.zh-CN.md) · [Development](DEVELOPMENT.md) · [macOS setup](MACOS.md) · [Platforms](PLATFORMS.md) · [Environment](ENVIRONMENT.md)

This repository publishes **two release lines that stay version-aligned but are tested and released
independently**: Windows from `main`, macOS from `macos-<version>`. This document is the canonical
process for both lines: what is produced, where it is built from, how to publish, how to fix a
published asset and how to roll back.

The Windows release is fully automated by
[`release-windows.yml`](../.github/workflows/release-windows.yml). The macOS line keeps its own
`ci-macos.yml` / `release-macos.yml` on the `macos-*` branches (not present on `main`), but follows
the same invariants and the same playbook below. The npm registry path
([`publish.yml`](../.github/workflows/publish.yml)) is paused and is not part of either release line.

## Two release lines

| Line | Branch | Version source | Tag | Asset | Release title | Pull-request CI | Release workflow |
|---|---|---|---|---|---|---|---|
| **Windows** | `main` | `package.json` | `v<version>` | `dsh-paper-translator-<version>-windows.tgz` (+ `.sha256`) | `dsh-paper-translator <version> (Windows)` | [`ci.yml`](../.github/workflows/ci.yml) | [`release-windows.yml`](../.github/workflows/release-windows.yml) |
| **macOS** | `macos-<version>` | the same `package.json` version | `v<version>-macos` | `dsh-paper-translator-<version>-macos.tgz` (+ `.sha256`) | `dsh-paper-translator <version> (macOS)` | `ci-macos.yml` on the macOS line | `release-macos.yml` on the macOS line |

The Windows line's latest release is the tag `v<version>` published automatically by
`release-windows.yml`; the macOS line tracks the same version on `macos-<version>` and publishes
`v<version>-macos` (producing `dsh-paper-translator-<version>-macos.tgz`). Check the
[releases page](https://github.com/page996/ToTranslateDSH/releases) for the currently published pair;
this document describes the process, not a pinned version.

## Invariants

These rules are not negotiable; every release action below follows from them.

1. **Tag content == release asset content.** An asset is always built by a workflow from the commit
   the tag points at. A tag push checks out its own tag; a manual dispatch checks out the tag named
   in its input. No asset is ever built from a branch HEAD and attached to a tag's release.
2. **Published tags are immutable.** A published tag is never moved, deleted or re-cut. The only
   exception is a correction that provably changes only docs or build scripts: it may reuse the tag
   only when the asset is rebuilt at the same time, the old and new SHA-256 are recorded in the
   release notes, and the release workflow re-runs on that tag. Never move a tag without changing its
   content; a user-visible fix always ships as a new patch version for both lines.
3. **One version number for both lines.** The macOS branch never invents its own version: it equals
   the Windows version it adapts, so the same version always means the same features. A macOS-only
   fix that changes the build therefore ships as a new patch version for **both** lines.
4. **Tag names are platform-scoped.** Windows releases only accept `v<major>.<minor>.<patch>`; macOS
   releases only accept the same tag with a `-macos` suffix. The Windows workflow refuses a tag that
   is not `v` + `package.json` version and never listens for `v*-macos`; the macOS workflow refuses a
   tag that is not `v` + `package.json` version + `-macos`.
5. **Only a breaking change bumps the major version.** Additive, backward-compatible features bump
   the minor version; fixes and documentation-only changes bump the patch version.
6. **The lines never edit each other.** The Windows source lives on `main`; the macOS deltas live
   only on `macos-<version>` (runtime detection, pipeline browser/interpreter handling, the startup
   environment check, the fallback-PDF font selection, plus tests/workflows/docs). Neither line
   overwrites the other line's release asset.

## Windows release (automated)

### 1. Prepare the version on `main`

1. Bump the version in `package.json` and the matching runtime constant in `index.js`. The version
   is the single source of truth: the release workflow derives the tag from it and refuses a tag that
   does not match.
2. Have the documentation owner update the version references in `README.md`, `README.zh-CN.md`,
   `docs/DETAIL.md` and `docs/DETAIL.zh.md` (and any other document that names the release version) in
   the same commit.
3. Run the local gates (offline, no user data touched):

   ```bash
   npm run ci        # workflow lint -> hygiene -> mocked tests -> tarball audit
   ```

4. Commit (`dsh-paper-translator <version>`) and push `main`. The push runs
   [`ci.yml`](../.github/workflows/ci.yml) on Node 20/22/24 plus the three-OS mocked matrix; the tag
   is only pushed after that pipeline is green.

### 2. Tag and push

```bash
git tag -a v<version> -m "dsh-paper-translator <version>"
git push origin main
git push origin v<version>
```

The tag push starts [`release-windows.yml`](../.github/workflows/release-windows.yml):

| Job | Runner | What it does |
|---|---|---|
| `verify` | `windows-latest` | checks out the tag; verifies the tag equals `v` + `package.json.version`; workflow lint, `node --check` over every tracked module, `python -m py_compile`, the strict mocked suite (`PT_REQUIRE_ALL_TESTS=1`) and the repository hygiene gate |
| `release` | `ubuntu-latest` | checks out the tag again; verifies the tag again; audits the tarball, runs `npm pack`, renames the tarball to `dsh-paper-translator-<version>-windows.tgz`, writes its `.sha256`, then creates or updates the `(Windows)` release |

The release job creates a **new** release with `gh release create --verify-tag` and a standard
`(Windows)` body (version, asset, tag provenance, install steps, links). If a release for the tag
already exists, it only replaces the assets (`gh release upload --clobber`) and enforces the
canonical `dsh-paper-translator <version> (Windows)` title; **historical release notes are kept**.

The workflow never publishes to npm. It has `contents: write` permission and uses the repository
`github.token` for `gh`.

### 3. Rebuilding an existing release from its tag

A workflow change or a corrupted upload can be repaired without moving the tag. Run the workflow
manually against the existing tag (Actions → *Release Windows* → *Run workflow*, or):

```bash
gh workflow run release-windows.yml -f tag=v<version>
```

The same tag/version checks, gates and pack run from that tag; the assets are replaced with
`--clobber`, the canonical `(Windows)` title is enforced and the historical release notes are kept.
Record the old and new asset SHA-256 when repairing a release users may already have downloaded.

### What the workflow refuses

- a tag that is not `v<major>.<minor>.<patch>` (for example `v1.13.1-macos`);
- a tag whose version differs from `package.json` at that commit;
- a tag that does not exist (`gh release create --verify-tag`);
- any attempt to build from a branch HEAD instead of the tag.

## macOS follow-up for a new Windows version

The macOS line is a git worktree so the Windows checkout stays untouched. Follow it for every new
version; the macOS branch keeps the Windows behaviour and re-applies only the macOS deltas.

```bash
git worktree add ../ToTranslateDSH-macos macos-<old-version>   # or reuse an existing worktree
cd ../ToTranslateDSH-macos
git fetch origin
git switch -c macos-<new-version>
git merge origin/main
# resolve version/documentation conflicts; keep only the macOS runtime deltas
node tools/test_platform.mjs && npm run ci
git push -u origin macos-<new-version>
git tag -a v<new-version>-macos -m "dsh-paper-translator <new-version> (macOS)"
git push origin v<new-version>-macos
```

- On the macOS line, `npm run ci` includes the real macOS toolchain gate
  (`node tools/ci/check-macos-toolchain.mjs`): PyMuPDF install, the plugin's own environment probe,
  extraction, rendering and the exact headless-Chrome argv used for the delivered PDF. A release is
  created only after that job passes on `macos-latest`.
- `release-macos.yml` verifies `v` + `package.json` version + `-macos`, checks out the tag, builds
  `dsh-paper-translator-<version>-macos.tgz` + `.sha256` and attaches them to the separate
  `(macOS)` release. The Windows release of the same version is never touched.
- The macOS deltas are confined to `lib/env.js` (interpreter/browser discovery), `lib/pipeline.js`
  (candidate lists, `.app` expansion, first-run flags), `index.js` (startup environment check),
  `python/render_paper.py` (fallback-PDF font selection) and the macOS tests/workflows/docs. See
  [MACOS.md](MACOS.md) for the machine setup and the manual verification checklist.

## macOS-only fix inside the same version

Prefer a new **patch version for both lines** (bump `main`, then repeat the Windows and macOS flows
above). Cutting the same version again in place rewrites what a published tag points at and defeats
reproducible downloads.

Only a provably **docs/build-only** correction may reuse the published macOS tag. In that exceptional
case:

1. Fix the branch, run the full macOS gate again, rebuild the asset.
2. Move the tag (`git tag -f`, force-push the tag), let `release-macos.yml` replace the asset with
   `--clobber`.
3. Record the old and new asset SHA-256 in the release notes and state why the tag moved.

Never change a tag without changing its content; never reuse the Windows tag for a macOS fix.

## Emergency rollback

- A wrong or wedged release is **disabled or deleted as a release**; the tag and its history stay.
  Cut a new patch from a fixed commit and let the normal flow publish it.
- If the failure is in the attached asset, rebuild it from its tag with the workflow dispatch flow
  and record the SHA-256 change.
- The two lines are independent: rolling back the Windows release never changes the macOS release and
  vice versa.
- Do not `git push --force` a branch, delete a tag, or rewrite published history as a rollback; those
  actions break downloads and are not part of this process.

## Branch protection and required checks

Recommended repository settings (Settings → Branches / Tags):

- **Protect `main` and `macos-*`**: require a pull request, require the `verify` check of the line's
  CI workflow, disallow force pushes and deletions, and apply the rules to administrators. The tag
  commit is then always a commit whose CI passed.
- **Protect tags `v*`**: restrict tag creation and updates to maintainers; force-pushing a tag is only
  the documented docs/build-only exception above.
- Keep the CI workflows running on `pull_request` and on pushes to the line's branch, so a release
  tag is only created after a green pipeline.
- A release is only ever created from a tag, never from a branch push. Keep the npm `publish.yml`
  path paused until a registry release is actually wanted.

## Local worktrees

```bash
git worktree add ../ToTranslateDSH-macos macos-1.12.0   # current macOS line; create the next line inside
git worktree list
git worktree remove ../ToTranslateDSH-macos             # when the work is merged and pushed
```

`main` stays checked out in the Windows directory; the macOS worktree is where the macOS line is
merged, tested and tagged. Both worktrees share one repository, so tags pushed from either one are
immediately visible to the other.

## 版本线与发布流程（中文摘要）

本仓库发布**两条版本号对齐、但独立测试、独立发布**的版本线：Windows（`main`）与 macOS
（`macos-<版本>`）。本文是两条线的正式流程。

| 线 | 分支 | tag | 资产 | 发布工作流 |
|---|---|---|---|---|
| Windows | `main` | `v<版本>` | `dsh-paper-translator-<版本>-windows.tgz`（+ `.sha256`） | `release-windows.yml`（自动） |
| macOS | `macos-<版本>` | `v<版本>-macos` | `dsh-paper-translator-<版本>-macos.tgz`（+ `.sha256`） | 该线分支上的 `release-macos.yml` |

当前状态：Windows 已发布 **1.13.1**（tag `v1.13.1`，由工作流自动构建）；macOS 线当前最新发布为
**1.12.0**（`v1.12.0-macos`，分支 `macos-1.12.0`），随后以 `macos-1.13.1` / `v1.13.1-macos` 跟进，
产出 `dsh-paper-translator-1.13.1-macos.tgz`。

**不变式**：

1. **tag 内容 == 附件内容**：资产只能由工作流从 tag 指向的提交构建；手动重跑也 checkout 输入的 tag，
   绝不用分支 HEAD 构建后挂到别的 tag 的 release 上。
2. **已发布 tag 不可移动**：正常修正一律发新 patch；仅“只改文档/构建”的修正才允许连同重建资产一起
   移动 tag，且必须在 release notes 记录旧/新 SHA-256 并重新跑工作流。禁止只改 tag 不改内容。
3. **两条线共用同一个版本号**：macOS 分支不自己升版；会改变构建的 macOS 修复按新 patch 两条线同步发布。
4. **tag 命名按平台区分**：Windows 只接受 `v主.次.补`；macOS 只接受带 `-macos` 后缀的同名 tag。两条
   工作流都会校验 tag 与 `package.json` 版本一致，并拒绝另一条线的 tag。
5. 只有**破坏性变更**才升主版本；新增向后兼容功能升次版本；修复与纯文档升补丁版本。

**Windows 发布（自动）**：在 `main` 上升 `package.json` 与 `index.js` 版本（文档版本引用由文档 owner
同步）→ `npm run ci` 全绿 → 提交并推送 `main` → 打并推 tag `v<版本>` → `release-windows.yml` 在
`windows-latest` 上校验 tag/版本并跑测试、hygiene，在 `ubuntu-latest` 上打包
`…-windows.tgz` + `.sha256` 并创建/更新 `(Windows)` release。已有 release 只
`gh release upload --clobber` 更新资产并纠正标题，**保留历史 notes**；新 release 使用标准
`(Windows)` 说明；创建时 `gh release create --verify-tag`。已有 tag 需要修复时用
`gh workflow run release-windows.yml -f tag=v<版本>` 从该 tag 重建并记录新旧 SHA。不做 npm 发布。

**macOS 跟进新版本**：在独立 worktree 中 `git switch -c macos-<新版本>` → `git merge origin/main` →
解决版本/文档冲突、只保留 macOS 运行时差异 → `node tools/test_platform.mjs && npm run ci`（含真实
macOS 工具链门禁）→ 推 `macos-<新版本>` 分支 → 打并推 `v<新版本>-macos` → `release-macos.yml` 的
`macos-toolchain` job（真实 PyMuPDF + 无头 Chrome）通过后构建并上传 `…-macos.tgz`。

**同一版本内的 macOS-only 修复**：优先两条线一起发新 patch；确属只改文档/构建的例外才允许移动
`-macos` tag，且必须连同重建资产、记录新旧 SHA 并重新校验。

**紧急回滚**：停用/删除错误的 release（保留 tag 与其历史），从修好的提交发新 patch；Windows 与
macOS 互不影响。不要用强推分支、删 tag、改历史来“回滚”。

**分支保护建议**：`main` 与 `macos-*` 要求 PR + 对应 CI 的 `verify` 通过、禁止 force push/删除；
tag `v*` 只允许维护者创建/更新（唯一例外是上述只改文档/构建的修正）；release 只从 tag 产生。

**本地工作树**：`git worktree add ../ToTranslateDSH-macos macos-<版本>`；Windows checkout 保持 `main`
不动，macOS 的合并、测试、打 tag 都在该 worktree 中完成。
