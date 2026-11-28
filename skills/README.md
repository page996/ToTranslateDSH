# Plugin-internal code-engineering skills (seeded, runtime-editable)

These five skills belong to the **plugin**, not to the workspace/Harness global skill catalog.
They serve only the plugin's margin-note (“随笔”) assistant when it is asked to plan, implement, verify,
revise or document code. The translation pipeline (`paper_translate`, extraction/render/contracts, job
pipeline) never loads or references them.

## Bundle files are read-only seeds

The files in this directory (`<skill-id>/SKILL.md` plus optional `references/*.md`) are the **first-run
seed** of the plugin's runtime skill store:

- store: `<workspace>/.dsh-paper-translator/skills/skills.json` (+ `skills.json.bak`, atomic write,
  serialized in-process writes) — this is the only editable source of truth;
- seeding: when the store does not exist, the Host imports these files once (front-matter
  `title`/`description` + body; `scope: workflow`, `enabled: true`, `builtin: true`, order as listed below,
  and the reference files mapped per skill);
- the bundle files are **never written back**; editing a skill in the workbench “技能” tab or through
  `PATCH /paper-translator/api/skills/<id>` only changes the runtime store;
- `builtin: true` only records provenance: built-in skills can be edited or deleted at runtime, and
  `POST /paper-translator/api/skills/restore` only re-adds missing built-ins (it never overwrites edits).

## Scopes and injection

- `scope: base` — injected into every note turn, in both “对话” (chat) and “代码” (code) modes.
- `scope: workflow` — injected only when the note composer is in code mode. An explicit per-note `skill`
  narrows the workflow set to that one enabled workflow skill (unknown/disabled/base ids are rejected).
- Deterministic order: `order` ascending, then id. Budgets: base ≤6000 chars, workflow ≤6000 chars, total
  ≤12000 chars; truncation appends `[... skill context truncated for token budget ...]` and sets
  `budget.clipped`. The exact block (`[skill-context]` header + skill sections + references) is reported by
  the `skill-context` NDJSON event and by `POST /paper-translator/api/skills/preview`, which share one
  builder with real injection.
- Skills are injected only through the plugin's own note-session context provider (no Host service
  wrapping/proxying, no global builtin). They are not installed into the Harness global skill catalog.

## Skills

| Skill | Scope (seed) | Use |
|---|---|---|
| `delivery-base` | workflow | schedule/dispatch/close a code batch, task card, acceptance scope |
| `delivery-build` | workflow | implement an approved batch inside an explicit write set |
| `delivery-verify` | workflow | independent read-only review / acceptance |
| `delivery-revise` | workflow | fix a confirmed defect list by root cause |
| `docs-owner` | workflow | own a documentation library: reorganize docs, architecture docs/README, navigation, doc-owner rules |

Each `SKILL.md` has YAML front matter (`title`, `description`) and a short workflow body; optional
`references/` files are seeded as skill references and are preserved read-only when editing in the UI.
Implementation-style code tasks must not modify the documentation library (`docs/**`, plugin README,
this directory); they propose documentation changes instead — the `docs-owner` skill covers documentation
governance work.

## Editing and packaging

- Runtime editing is available through the workbench “技能” tab (list/editor/enable/delete/restore/preview)
  and the skills HTTP API described in the plugin README.
- Changing these seed files themselves still requires a plugin version bump/freeze-manifest update like any
  other plugin source file; existing installations keep their runtime store unchanged (a seed change only
  affects fresh installs unless a built-in skill is deleted and then restored).
- The legacy `reader.html` code chat reads the same runtime store (at most one skill per turn, `name` = id
  alias, keyword auto-pick restricted to enabled workflow skills).
