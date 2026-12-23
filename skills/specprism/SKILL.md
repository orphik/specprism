---
name: specprism
description: "100% free MIT SpecPrism v3 adversarial PR & invariant gate. Activate before coding to refract ideas into Pre-Prompt Guardrails and .specprism/invariants.yaml, before opening/merging PRs to catch fake tests, silent regressions, and bloat (max 3 findings, silent on PASS), and after bugs to lock regression invariants."
license: MIT
compatibility: "Node.js 20+ standard library only for bundled scripts. Works across Antigravity, Claude Code, Cursor, Codex, Windsurf, and Gemini CLI, plus the 3-tool MCP server at https://spec-prism.app/mcp."
metadata:
  version: "3.2.3"
  domain: "adversarial-pr-gate-and-invariants"
  homepage: "https://spec-prism.app"
---

# SpecPrism v3 — Adversarial PR & Invariant Gate

AI coding agents default to cheerleading, deleting or mocking failing tests, and over-engineering simple ideas. **SpecPrism v3** replaces bloated boards with one tight loop:

1. **Before coding (`specprism_refract`)** — Lock Pre-Prompt Guardrails, inspect 3 architectural forks + explicit v1 scope cuts, and commit `.specprism/invariants.yaml`.
2. **Always-on peer posture (`colleague.md`)** — Install the anti-sycophancy rule so your agent pushes back before writing the wrong code.
3. **Before merge (`specprism_gate`)** — Run Layer 1 (`$0` forensics for TypeScript/JS, Rust, Python, and Go), optional Layer 2 (`--mutate --test-cmd "npm test"`), and Layer 3 (adversarial peer LLM). Max 3 findings per PR; **silent on `PASS`**.
4. **After any bug (`specprism_lock_invariant`)** — Add a concrete `INV-NNN` rule to `.specprism/invariants.yaml` so the bug class can never regress.

## Install Always-On Peer Rule

Resolve `<SKILL_DIR>` as the directory containing this `SKILL.md` file:

```bash
node "<SKILL_DIR>/scripts/install-rules.mjs" --out . --posture adversarial
```

This writes `.agents/rules/colleague.md` (`trigger: always_on`), idempotent markers in `CLAUDE.md`, and `.cursorrules` / `.mdc`.

## Install Hooks (Claude Code + Antigravity)

```bash
npx specprism@3.2.3 init --hooks
```

Adds `.claude/settings.json`, `.agents/hooks.json`, and shared Node scripts in `.specprism/hooks/*.mjs`. The guard blocks `--no-verify`, force-pushes, and recursive forced deletes. The Stop gate runs Layer 1 before the agent finishes. Existing hook files are kept unless you pass `--force`.

## 3-Tool MCP Server (`https://spec-prism.app/mcp`)

| Tool | Purpose |
| :--- | :--- |
| `specprism_refract` | Idea + Pre-Prompt Guardrail presets + custom rules -> 3 forks, scope cuts, `.specprism/invariants.yaml`, and Bootstrap Charter |
| `specprism_gate` | Unified git diff (or `auditFiles` for whole-repo audit) + optional `invariantsYaml` and `prClaims` -> Layer 1 forensics + optional Layer 3 peer audit (`PASS` silent / `BLOCK` max 3) |
| `specprism_lock_invariant` | Upsert a single `INV-NNN` invariant into `.specprism/invariants.yaml` |

**Cross-model review:** pass `authorModel` (the model that wrote the diff), `differentFamilyOnly: true`, and `enableLlm: true` to `specprism_gate` to require a Layer 3 reviewer from another vendor. This needs a BYOK key for that vendor or OpenRouter. Check `crossFamilyVerified` in the result; if it is `false`, `llmSkippedReason` says why and only Layer 1 ran.

**Resources (read on demand, no token cost until read):**

- `specprism://invariants/presets` — the 6 guardrail presets + starter YAML
- `specprism://dialects/{family}` — model prompting profile; short aliases such as `anthropic`, `google`, and `openai` work
- `specprism://guides/dual-harness-hooks` — hook setup reference
- `specprism://skill/SKILL.md` — this guide

**Prompts:** `refract_before_code`, `gate_diff_adversarially`, `pre_pr_audit`, `lock_regression`, `audit_invariants_health`.

## CLI & GitHub Action

```bash
npx specprism@latest refract "your idea" --preset auth_fail_closed --out .specprism/invariants.yaml
npx specprism@latest gate --base main
npx specprism@latest gate --audit --no-llm
```

```yaml
- uses: orphik/specprism/gate@main
  with:
    invariants-path: .specprism/invariants.yaml
    base-ref: ${{ github.base_ref }}
```

## Hard Guardrails

1. Never mock the core module under test, weaken assertions, or commit `.skip`/`.todo` to turn CI green.
2. Never bypass pre-push hooks (`--no-verify`).
3. Keep `max_pr_findings: 3` — fix high-signal bugs, never ship nitpick walls.
4. Never read or echo secrets (`.env*`, `*.pem`, `*.key`, tokens).
5. Never flip `assumptions:` from `unverified` to `verified` without concrete live `observed_value` and `source` evidence.
