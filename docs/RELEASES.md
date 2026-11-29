# Release lines, CI and maintenance / 版本线、CI 与维护

[Back to English README](../README.md) · [中文入口页](../README.zh-CN.md) · [Platforms](PLATFORMS.md) · [Environment](ENVIRONMENT.md)

This repository publishes **two release lines that stay version-aligned but are maintained, tested
and released independently**:

| Line | Branch | Version source | Tag | Asset | Release title | CI | Release workflow |
|---|---|---|---|---|---|---|---|
| **Windows** | `main` | `package.json` | `v<version>` | `dsh-paper-translator-<version>-windows.tgz` | *dsh-paper-translator <version> (Windows)* | [`ci.yml`](../.github/workflows/ci.yml) | published from `main`; npm path is [`publish.yml`](../.github/workflows/publish.yml) (paused) |
| **macOS** | `macos-<version>` | same `package.json` version | `v<version>-macos` | `dsh-paper-translator-<version>-macos.tgz` (+ `.sha256`) | *dsh-paper-translator <version> (macOS)* | [`ci-macos.yml`](../.github/workflows/ci-macos.yml) | [`release-macos.yml`](../.github/workflows/release-macos.yml) |

Current state: Windows **1.12.0** (`v1.12.0`, unchanged) and macOS **1.12.0** (`v1.12.0-macos`,
branch `macos-1.12.0`).

## Rules

1. **One version number for both lines.** The macOS branch never invents its own version: it always
   equals the Windows release it adapts. macOS-only fixes therefore do **not** bump `package.json`.
2. **The macOS tag ends in `-macos`** and the release workflow refuses anything that is not
   `v` + `package.json` version + `-macos`, so a Windows tag/release can never be overwritten.
3. **The Windows line is never edited from the macOS branch.** `main` keeps the Windows source; the
   macOS deltas live only on `macos-<version>` (four runtime files plus tests/workflows and docs).
4. **Each line has its own CI.** A push to `macos-*` runs `ci-macos.yml`; a push to `main` runs
   `ci.yml`. Neither workflow runs the other line's release.
5. **A macOS release is gated by a real macOS run.** `release-macos.yml` first runs the
   `macos-toolchain` job on `macos-latest` (real PyMuPDF + real headless Chromium), then builds and
   attaches the asset.

## What each CI workflow runs

`ci-macos.yml` mirrors the Windows design and adds one macOS-only job:

| Job | Runner | What it proves |
|---|---|---|
| `verify` | `ubuntu-latest` × Node 20/22/24 | workflow lint, `node --check` over every tracked module, `python -m py_compile`, strict mocked suite, repository hygiene, npm tarball audit |
| `cross-platform` | `ubuntu-latest`, `macos-latest`, `windows-latest` | the platform branches of the same code: `tools/test_platform.mjs` (interpreter/browser candidates, venv layout, headless-Chrome argv, workspace path rules) and the mocked suite |
| `macos-toolchain` | `macos-latest` | **real** toolchain: PyMuPDF install, `python/env_probe.py`, synthetic-paper extraction, renderer, and the exact headless-Chrome argv used for the delivered PDF (`tools/ci/check-macos-toolchain.mjs`) |

Run them locally:

```bash
npm run ci          # everything, including the real macOS gate (skips with a notice off macOS)
npm run ci:macos    # only the real macOS toolchain gate
npm test            # mocked suite
node tools/test_platform.mjs
```

## Maintaining the macOS line

The working copy lives in a git worktree so the Windows checkout stays untouched:

```bash
git worktree add ../ToTranslateDSH-macos macos-<version>
# edit in ../ToTranslateDSH-macos, then:
npm run ci
git push origin HEAD:macos-<version>
```

### A new Windows version ships (for example 1.12.1)

```bash
cd ../ToTranslateDSH-macos
git fetch origin
git switch -c macos-1.12.1              # new version line
git merge origin/main                   # take the Windows changes; resolve version/docs
node tools/test_platform.mjs && npm run ci
git push -u origin macos-1.12.1
git tag -a v1.12.1-macos -m "dsh-paper-translator 1.12.1 (macOS)"
git push origin v1.12.1-macos           # release-macos.yml builds + attaches the asset
```

### A macOS-only fix inside the same version

Keep `package.json` untouched, run `npm run ci`, push the branch, then move the tag so the
published asset matches the maintained branch head:

```bash
git tag -f -a v<version>-macos -m "dsh-paper-translator <version> (macOS)"
git push -f origin v<version>-macos        # release-macos.yml re-uploads with --clobber
```

Moving a published tag rewrites what the release points at and defeats reproducible downloads;
prefer cutting a new **patch version for both lines** when a user-visible fix must replace an
already-published asset. Keep the force-move path only for a provably build-only/docs correction,
and record the old/new asset SHA-256 in the release notes.

The Windows tag/release of that version is never touched by either action.

### Releasing the Windows line

`main` keeps the Windows source. Until a `release-windows.yml` exists, prepare it manually:

```bash
# on main, after the version bump/tests and tag push
npm run ci
npm pack
mv ./*.tgz dsh-paper-translator-<version>-windows.tgz
sha256sum dsh-paper-translator-<version>-windows.tgz > dsh-paper-translator-<version>-windows.tgz.sha256
gh release create v<version> dsh-paper-translator-<version>-windows.tgz* \
  --title "dsh-paper-translator <version> (Windows)" --notes-file <notes>
```

A future `release-windows.yml` should mirror `release-macos.yml`: trigger on `v*` tags excluding
`v*-macos`, verify the tag equals `v` + `package.json` version, check out that tag, run the gates,
build the `-windows.tgz` + SHA-256 and create/update the `(Windows)` release.

## Shared code vs macOS deltas

The macOS branch keeps the translation, notes, graph and evidence modules byte-identical to the
Windows release. The deltas are limited to:

| File | Why it differs |
|---|---|
| `lib/env.js` | interpreter/browser discovery on macOS: DSH Desktop runtime detection, Apple CLT shim guard, venv `--copies` + ad-hoc re-sign for `.app` interpreters, "prefer the ready interpreter" |
| `lib/pipeline.js` | candidate lists, `.app` bundle expansion for `chromePath`, first-run flags for the headless print |
| `index.js` | live environment check at startup; agent-tool source paths accept the Session working directory |
| `python/render_paper.py` | fallback-PDF CJK font discovery (macOS font directories, embeddability check) |
| `tools/` + `.github/workflows/` | the macOS toolchain gate, platform assertions and the macOS CI/release workflows |

Details and evidence: [PLATFORMS.md](PLATFORMS.md) (*macOS verification run*).

---

## 版本线、CI 与维护（中文摘要）

两条版本线**版本号对齐、独立维护、独立测试、独立发布**：

| 线 | 分支 | 版本来源 | tag | 资产 | CI | 发布工作流 |
|---|---|---|---|---|---|---|
| **Windows** | `main` | `package.json` | `v<版本>` | `…-<版本>-windows.tgz` | `ci.yml` | 由 `main` 发布；npm 走 `publish.yml`（暂停） |
| **macOS** | `macos-<版本>` | 同一个 `package.json` | `v<版本>-macos` | `…-<版本>-macos.tgz`（+ `.sha256`） | `ci-macos.yml` | `release-macos.yml` |

- 版本号只用一套：macOS 分支不自己升版，始终等于它所适配的 Windows 版本；仅 macOS 的修复**不**改
  `package.json`。
- macOS tag 必须带 `-macos`，发布工作流会拒绝其他形式，因此不会覆盖同版本的 Windows release。
- Windows 源码只在 `main` 改；macOS 差异只存在于 `macos-<版本>` 分支的五类文件（见上表）。
- 两条线各有 CI：`macos-*` 推送跑 `ci-macos.yml`，`main` 推送跑 `ci.yml`；macOS 的 workflow 在
  `macos-latest` 上有真实工具链 job（装 PyMuPDF → 环境探测 → 合成论文抽取 → 渲染 → 无头 Chrome 打印），
  发布前必须先通过。
- 本机命令：`npm run ci`（含真实 macOS 门禁，非 macOS 自跳过）、`npm run ci:macos`、`npm test`、
  `node tools/test_platform.mjs`。
- 跟进新 Windows 版本：merge `origin/main` → `npm run ci` → 推 `macos-<新版本>` 分支 → 打并推
  `v<新版本>-macos`；同版本内只修 macOS：不动 `package.json`，跑通 `npm run ci` 后 `git tag -f` 移动
  tag 并强推，发布工作流会 `--clobber` 更新资产（Windows release 不受影响）。
